# SHF — Ca làm, nghỉ, lưới lịch, lịch của tôi

Brief: §9 (ca làm, khả dụng, kỹ năng, tài nguyên, chế độ xem, nhận lịch, theo dõi, khóa lạc quan), §8 (nhắc lịch), §5 (quyền `shift.*`), §13 · Phase: 1 · Sprint: S5 (US-SHF-01…12; nhắc lịch và "đã nhận" là US-BKG-19…21 trong `BKG-booking.md`)

Quy ước chung:
- Quyền theo `permissions.md` §2: `shift.manage` (Chủ sở hữu `all`, Quản lý `branch`), `shift.view` (`own`/`branch`/`all`), `shift.register` (`own`, tạo yêu cầu nghỉ/đổi ca cho chính mình). Điều kiện SQL theo phạm vi: `permissions.md` §7.4 (viết ở S5-01b). Thiếu quyền → 403; ca/yêu cầu ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi.
- Ca làm gắn **người làm** (`branch_performers`, S4) ở một cơ sở; giờ lưu UTC, nhập và hiển thị `Asia/Ho_Chi_Minh` (bất biến 10). Một người có thể có ca ở hai cơ sở nhưng **không chồng giờ trên toàn tenant**.
- **Khả dụng = ca làm − lịch đã nhận − nghỉ − thời gian dọn phòng** (brief §9). Cơ sở chưa bật "tính theo ca" (`use_shifts`, mặc định tắt) giữ nguyên cách tính của S4 (Q-44 (a)): chuyển cơ sở sang "tính theo ca" là thao tác có chủ đích, không đổi hành vi ngầm.
- Không tự hủy, không tự đổi lịch đã nhận khi ca/nghỉ đổi: hệ thống **cảnh báo** lịch bị ảnh hưởng, người có `appointment.approve` xử lý.
- Mọi thay đổi ca/nghỉ ghi audit cùng transaction (chỉ id + mã trường; không lý do tự do). Realtime và push chỉ tới người có quyền xem (`shift.view` phủ ca đó, hoặc chính người liên quan).
- Hai người sửa cùng lúc không ghi đè nhau: khóa lạc quan `version` (409 `VERSION_CONFLICT`); không chồng ca/chồng lịch dù đua song song (khóa dòng `branch_performers` như quyết định 34 của `erd.md`).

## US-SHF-01: Mẫu ca

**Là** Quản lý, **tôi muốn** tạo mẫu ca (sáng, chiều, tối, full…) cho cơ sở, **để** xếp ca nhanh và thống nhất.

**Tiêu chí nghiệm thu**
- [ ] Cần `shift.manage` phủ cơ sở; mẫu gồm tên + một hoặc nhiều đoạn giờ (ví dụ full = 08:00–12:00 + 13:00–17:00), đoạn không chồng nhau, nằm trong một ngày, bước 5 phút.
- [ ] Cơ sở mới có mẫu gợi ý Sáng 08:00–12:00, Chiều 13:00–17:00, Tối 17:00–20:00, Full (sửa/xóa được).
- [ ] Mẫu đang được ca dùng chỉ lưu trữ được (ca đã xếp giữ nguyên giờ, không đổi theo mẫu).
- [ ] Đoạn giờ nằm ngoài giờ mở cửa của cơ sở → cảnh báo (không chặn).
- [ ] Audit `shift_template.changed`.

**Ghi chú:** `shift.manage` ≥ `branch`. **Ưu tiên:** Must · **Ước lượng:** S

## US-SHF-02: Xếp ca theo tuần, lặp lại

**Là** Quản lý, **tôi muốn** xếp ca cho từng người theo tuần và lặp lại, **để** không phải nhập từng ngày.

**Tiêu chí nghiệm thu**
- [ ] Chọn người + ngày + mẫu ca → tạo ca; chọn "Nghỉ" xóa ca của ngày đó.
- [ ] "Sao chép tuần trước" và "Lặp lại N tuần" (tối đa 12) cho một người hoặc cả cơ sở; ngày đã có ca bị bỏ qua và liệt kê, không ghi đè.
- [ ] Ca chồng giờ của cùng người (kể cả ở cơ sở khác) bị từ chối 409 `SHIFT_OVERLAP`, nêu ngày vi phạm.
- [ ] Xóa/sửa ca còn lịch `pending`/`confirmed`/`checked_in`/`in_progress` nằm ngoài ca mới → vẫn lưu, trả danh sách lịch bị ảnh hưởng (id) và push cho người duyệt (US-SHF-09).
- [ ] Chỉ người làm đang `active` của cơ sở mới xếp được.
- [ ] Sửa ca dùng `version`; audit `shift.changed` (số ca, khoảng ngày; không liệt kê tên).

**Ưu tiên:** Must · **Ước lượng:** M

## US-SHF-03: Bật "tính khả dụng theo ca"

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** bật tính khả dụng theo ca cho từng cơ sở khi đã xếp ca xong, **để** khung giờ trống của trang đặt lịch phản ánh ca thật.

**Tiêu chí nghiệm thu**
- [ ] Công tắc `use_shifts` theo cơ sở (cần `booking.settings` phủ cơ sở), mặc định tắt.
- [ ] Khi bật: người làm **không có ca** trong khung đó không còn khả dụng; khung giờ không còn người làm nào thì không hiện cho khách.
- [ ] Trước khi bật, hiển thị cảnh báo số ngày tới (14 ngày) chưa có ca cho người làm đang hoạt động.
- [ ] Bật/tắt không đổi lịch đã nhận; audit `branch.booking_settings_changed`.
- [ ] Giữ chỗ (15 phút) và đề xuất giờ khác kiểm cùng quy tắc.

**Ghi chú:** đây là bước đóng cổng §14 "không trùng lịch trong pilot". **Ưu tiên:** Must · **Ước lượng:** M

## US-SHF-04: Nhân viên xin nghỉ

**Là** KTV/Bác sỹ/Sale, **tôi muốn** đăng ký nghỉ (một hoặc nhiều ngày, cả ngày hoặc theo giờ), **để** quản lý biết và không xếp lịch cho tôi.

**Tiêu chí nghiệm thu**
- [ ] Cần `shift.register` (`own`): chỉ tạo cho chính mình; tạo cho người khác → 404.
- [ ] Yêu cầu có khoảng thời gian, lý do (ghi chú tự do, không vào log/audit/push), trạng thái `pending`.
- [ ] Không tạo được yêu cầu trong quá khứ hoặc chồng một yêu cầu nghỉ khác còn hiệu lực (409 `TIME_OFF_OVERLAP`).
- [ ] Người tạo tự hủy được khi còn `pending`.
- [ ] Quản lý nhận thông báo `time_off_requested` (US-SHF-09).
- [ ] Audit `time_off.requested`.

**Ưu tiên:** Must · **Ước lượng:** S

## US-SHF-05: Duyệt nghỉ

**Là** Quản lý, **tôi muốn** duyệt hoặc từ chối yêu cầu nghỉ, **để** khả dụng và lịch phản ánh đúng.

**Tiêu chí nghiệm thu**
- [ ] Cần `shift.manage` phủ cơ sở của người xin; ngoài phạm vi → 404.
- [ ] Màn duyệt hiện số lịch đã nhận bị ảnh hưởng (danh sách, mở được lịch); duyệt khi còn lịch bị ảnh hưởng vẫn được, kèm xác nhận rõ ràng; **không tự hủy hay đổi lịch**.
- [ ] Duyệt → khung nghỉ trừ khỏi khả dụng ngay (kể cả giữ chỗ mới); từ chối cần lý do ngắn (không vào log).
- [ ] Người xin nhận push `time_off_decided` (chỉ trạng thái, không lý do).
- [ ] Hai quản lý duyệt cùng lúc: một thành công, người kia 409 `VERSION_CONFLICT`; không duyệt lại yêu cầu đã quyết (409 `INVALID_TRANSITION`).
- [ ] Quản lý/Chủ sở hữu cũng ghi nghỉ trực tiếp cho người khác (tạo ở trạng thái `approved`), audit `time_off.created_by_manager`.
- [ ] Audit `time_off.decided`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-SHF-06: Xin đổi ca

**Là** nhân viên, **tôi muốn** xin đổi một ca của mình sang ca/ngày khác, **để** linh hoạt khi có việc riêng.

**Tiêu chí nghiệm thu**
- [ ] Cần `shift.register` (`own`): chọn ca của mình + mẫu/ngày đích; trạng thái `pending`; duyệt như US-SHF-05 (Q-45 (a): quản lý duyệt, không cần đồng nghiệp đồng ý).
- [ ] Duyệt → ca cũ được thay bằng ca mới trong một transaction, kiểm chồng ca; lỗi chồng ca → 409 `SHIFT_OVERLAP`, yêu cầu vẫn `pending`.
- [ ] Hiện lịch hẹn bị ảnh hưởng như US-SHF-05.
- [ ] Audit `shift_swap.requested`, `shift_swap.decided`.

**Ghi chú:** đổi ca **giữa hai nhân viên** để sau (Q-45). **Ưu tiên:** Should · **Ước lượng:** M

## US-SHF-07: Khả dụng trừ ca và nghỉ

**Là** hệ thống, **tôi muốn** tính khung giờ trống = ca − lịch − nghỉ − dọn phòng, **để** form đặt lịch và duyệt lịch không đưa ra giờ người làm vắng.

**Tiêu chí nghiệm thu**
- [ ] Hàm thuần có test bảng: một/nhiều đoạn ca, ca qua giờ đóng cửa, nghỉ theo giờ, nghỉ cả ngày, dọn phòng, lịch chồng, người làm nhiều cơ sở.
- [ ] Cơ sở `use_shifts = false` cho kết quả **y hệt S4** (test hồi quy).
- [ ] Màn duyệt lịch hiện người làm rảnh/bận/nghỉ/ngoài ca; gán người ngoài ca bị 409 `PERFORMER_OFF_SHIFT` (Quản lý có `appointment.approve` vẫn đề xuất giờ khác được).
- [ ] 20 yêu cầu giữ chỗ/duyệt song song, kể cả khi ca vừa bị sửa, không bao giờ ra hai lịch chồng hoặc lịch ngoài ca (cổng §14).
- [ ] p95 truy vấn khả dụng một cơ sở/ngày < 300 ms với 30 người làm, 200 lịch.

**Ưu tiên:** Must · **Ước lượng:** L

## US-SHF-08: Lưới lịch ngày/tuần/theo người, kéo-thả

**Là** Quản lý, **tôi muốn** một lưới (cột = nhân sự, hàng = khung giờ) có ca, nghỉ và lịch, và kéo-thả lịch sang người/giờ khác, **để** thấy ngay ai rảnh và gán nhanh.

**Tiêu chí nghiệm thu**
- [ ] Ba chế độ: ngày (cột = người làm, kèm cột phòng/giường), tuần, theo người; ô ngoài ca xám, nghỉ có nhãn, lịch có màu theo trạng thái.
- [ ] Kéo lịch `confirmed`/`pending` sang người/giờ khác: gọi cùng API sửa/dời lịch của S4 (`version`), kiểm khả dụng + kỹ năng + ca; ô không hợp lệ hiện lý do, thả vào bị từ chối, lịch quay về chỗ cũ (optimistic UI có hoàn tác khi lỗi).
- [ ] Hai quản lý cùng sửa: người sau nhận 409, lưới tải lại lịch mới, không ghi đè.
- [ ] Realtime: lịch/ca đổi hiện trên lưới người khác < 2 giây p95, chỉ cho người có quyền xem (`shift.view`/`appointment.view` phủ).
- [ ] Người chỉ `own` thấy lưới chỉ có chính mình; không có quyền `appointment.approve` thì không kéo-thả (chỉ xem).
- [ ] Bàn phím dùng được (chọn ô, "Dời tới…" thay cho kéo); điện thoại 390 px hiển thị danh sách thay lưới.

**Ghi chú:** dữ liệu lịch dùng `appointment.view` + phạm vi như S4. **Ưu tiên:** Must · **Ước lượng:** L

## US-SHF-09: Thông báo ca, nghỉ, lịch bị ảnh hưởng

**Là** Quản lý hoặc nhân viên liên quan, **tôi muốn** nhận thông báo khi có yêu cầu nghỉ/đổi ca, khi được duyệt/từ chối, khi ca của mình bị đổi và khi ca/nghỉ làm lịch đã nhận bị ảnh hưởng, **để** xử lý kịp.

**Tiêu chí nghiệm thu**
- [ ] Mã thông báo/push: `time_off_requested`, `time_off_decided`, `shift_changed`, `appointments_affected`; người nhận lọc theo quyền + phạm vi ở server (Quản lý phủ cơ sở / chính người liên quan); người ngoài phạm vi không nhận realtime lẫn push.
- [ ] Payload push chỉ id + mã; chế độ riêng tư không hiện nội dung; không tên khách, lý do, SĐT.
- [ ] Nhân viên tắt được từng loại trong cài đặt thông báo; giờ im lặng áp như S3.
- [ ] Gộp: sửa nhiều ca một lúc chỉ gửi một `shift_changed` mỗi người.

**Ưu tiên:** Must · **Ước lượng:** M

## US-SHF-10: Theo dõi số khách, giờ làm, vắng mặt

**Là** Quản lý, **tôi muốn** xem số khách mỗi người/ca, giờ làm thực tế và tỉ lệ vắng mặt, **để** đánh giá năng suất (nền cho hoa hồng sau này).

**Tiêu chí nghiệm thu**
- [ ] Cần `report.view` (phạm vi `own`/`branch`/`all` theo role); KTV chỉ thấy số của mình.
- [ ] Theo khoảng ngày + cơ sở + người làm: số lịch theo trạng thái, số khách (đếm khách duy nhất), giờ làm thực tế = tổng `check-in → hoàn thành` của lịch `completed`, giờ ca xếp, tỉ lệ vắng = `no_show` / (`completed` + `no_show`).
- [ ] Không có doanh thu hay hoa hồng (Q-30 (a)); không dữ liệu da/sức khỏe, không tên khách trong báo cáo.
- [ ] Xuất không có ở S5.

**Ưu tiên:** Should · **Ước lượng:** M

## US-SHF-11: Tổng quan rút gọn

**Là** Chủ sở hữu/Quản lý/nhân viên, **tôi muốn** một trang Tổng quan sau đăng nhập, **để** thấy việc cần làm hôm nay (Q-29 (a)).

**Tiêu chí nghiệm thu**
- [ ] Số liệu lọc theo quyền + phạm vi ở server: tin chưa trả lời/quá hạn SLA (`chat.view`), lịch hôm nay, lịch chờ duyệt (`appointment.view`/`approve`), yêu cầu nghỉ chờ duyệt (`shift.manage`), khách mới 7 ngày (`customer.view`), cảnh báo Zalo cần quét lại (`channel.view`), lịch bị ảnh hưởng chưa xử lý.
- [ ] Thẻ nào người dùng không có quyền thì **không hiện** (không hiện số 0 giả).
- [ ] Không "Doanh thu dự kiến", không cảnh báo kho, không campaign (Q-29 (a)).
- [ ] Bấm thẻ chuyển tới màn tương ứng đã lọc.
- [ ] Mở < 2 giây trên 4G; số liệu tải từ một API, không gọi N lần.

**Ưu tiên:** Should · **Ước lượng:** M

## US-SHF-12: Lịch của tôi hôm nay (điện thoại)

**Là** KTV/Bác sỹ, **tôi muốn** thấy danh sách lịch của tôi hôm nay và ca của tôi trên điện thoại, **để** biết khách tiếp theo.

**Tiêu chí nghiệm thu**
- [ ] Cần `appointment.view` (`own`) + `shift.view` (`own`); chỉ lịch của chính mình (`performer_user_id = tôi`), sắp theo giờ, kèm ca hôm nay và ca ngày mai.
- [ ] Mỗi lịch: giờ, dịch vụ, tên khách (SĐT che theo quyền), phòng/giường, trạng thái, nút "Đã nhận" (US-BKG-20) và nút trạng thái tại spa theo quyền S4.
- [ ] Ngày không có ca/nghỉ hiện rõ "Bạn nghỉ hôm nay".
- [ ] Mở từ push `appointment_assigned` tới đúng lịch; PWA mở < 2 giây trên 4G; cập nhật realtime.
- [ ] Không có dữ liệu da/sức khỏe trên màn này.

**Ưu tiên:** Must · **Ước lượng:** M

## Ngoài phạm vi S5

- Đổi ca giữa hai nhân viên (cần đồng nghiệp đồng ý), ca xoay vòng tự động, chấm công bằng định vị/check-in ca (Phase 2), tính hoa hồng, quiet mode "theo ca" của push (cột `quiet_mode='shift'` đã chừa sẵn), tự nhận lịch chưa gán (Q-46).
- Doanh thu, kho, báo cáo campaign (S7).

## Câu hỏi mở

Phát sinh khi lập kế hoạch S5, ghi ở `open-questions.md` (Q-45…Q-48): đổi ca, tự nhận lịch chưa gán, nhắc lịch (khung giờ, opt-out), xử lý lịch bị ảnh hưởng. Q-29, Q-30 chọn theo đề xuất (a) (luật 13/11/2026).
