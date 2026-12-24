# Wireframe: trang Lịch hẹn (nhân viên)

Brief: §8, §9 · Story: US-BKG-04, -08, -09, -10, -11, -13, -14, -15, -16, -17, -22 · Vai trò: Chủ sở hữu, Quản lý, Sale, KTV, Bác sỹ (mục hiện theo quyền, server vẫn kiểm) · Cập nhật: 2026-11-14 (Q-37, Q-39, Q-40, Q-43 chốt)

**Đề xuất S18-01, chờ chủ dự án duyệt.**

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Appointments.tsx` (`Appointments`), `Booking.tsx` (`AppointmentForm`). Khung app theo `app-shell.md`; bên dưới chỉ vẽ **vùng nội dung**. Lấy từ demo: tiêu đề + nút "Tạo lịch hẹn", `Tabs` Theo ngày / Theo tuần / Chờ duyệt, chọn ngày với mũi tên, thẻ lịch có `Badge` trạng thái, hộp thoại chi tiết có lịch sử, form trong `Modal`, lưới nút giờ. **Không** lấy: bảng `transitions` của demo (có cạnh hủy/từ chối thêm; chỉ dùng đúng bảng brief §8, Q-37 (a)), kiểm quyền theo `state.role` phía client (quyền do server quyết định), danh sách khách tải hết, chọn cơ sở cố định theo role, giờ cứng `09:00…16:00` (giờ từ API khả dụng US-BKG-04), "Sửa lịch" cho KTV.

**Route:** danh sách `/lich-hen` (tham số `?tab=ngay|tuan|cho-duyet&date=YYYY-MM-DD`); chi tiết `/lich-hen?id=<uuid>` mở hộp thoại trên danh sách. Route chi tiết này **chốt** để S4-11 (Service Worker dựng URL từ `kind` + UUID) và S4-13 dùng chung. Mở id ngoài phạm vi hoặc tenant khác → trang 404 chung.

## Theo ngày (PC)

```
┌────────────────────────────────────────────────────────────────────────────┐
│ [1] Lịch hẹn            [Khách đến, dùng dịch vụ]     [ + Tạo lịch hẹn ]   │
│ [2] [Theo ngày] [Theo tuần] [Chờ duyệt (2)]                                │
│ [3] [<]  Thứ bảy, 15/11/2026  [>]  [📅]                                    │
│ ┌──────────────┬──────────────┬──────────────┬──────────────┐              │
│ │ [4] 14:30    │ Nguyễn Lan   │ Trần Hà      │ Chưa gán     │              │
│ │ Giờ  KTV     │ 09:00-10:00  │ 09:30-10:15  │ 10:00-11:00  │              │
│ │ 09:00        │ [5] Chị Ngọc │ Chị Mai      │ Khách        │              │
│ │              │ Chăm sóc da  │ Peel da      │ Chăm sóc da  │              │
│ │              │ [Đã xác nhận]│ [Đang làm]   │ [Chờ duyệt]  │              │
│ └──────────────┴──────────────┴──────────────┴──────────────┘              │
│ [6] Không có lịch nào trong ngày này.                                      │
└────────────────────────────────────────────────────────────────────────────┘
```

1. Nút "Tạo lịch hẹn" chỉ hiện khi có `appointment.create` (KTV, Bác sỹ không thấy). Nút "Khách đến, dùng dịch vụ" chỉ có ở "Theo ngày", mở hộp thoại tại quầy: xem [customer-profile.md, "S30: Khách đến, dùng dịch vụ (tại quầy)"](customer-profile.md#s30-khách-đến-dùng-dịch-vụ-tại-quầy).
2. Tab "Chờ duyệt" chỉ hiện với `appointment.approve`; số trong ngoặc do server tính trong phạm vi, cùng số trên menu.
3. Chọn ngày; khoảng truy vấn tối đa 7 ngày mỗi lần (US-BKG-15).
4. Cột = người làm có lịch trong ngày, thêm cột "Chưa gán" cho lịch `pending` chưa có người. Hàng = giờ, bước 15 phút. Người `own` chỉ có đúng một cột của mình.
5. Thẻ lịch: tên khách (theo `customer.view`: không xem được khách → "Khách", không mở hồ sơ), dịch vụ, `Badge` trạng thái. Nền theo trạng thái; trạng thái luôn có chữ, không chỉ màu. Bấm thẻ → hộp thoại chi tiết.
6. Rỗng: dòng chữ giữa vùng, kèm nút "Tạo lịch hẹn" nếu có quyền.

## Theo tuần (PC)

```
┌────────────────────────────────────────────────────────────────────────────┐
│ [<]  Tuần 10/11 - 16/11/2026  [>]        [Theo nhân viên] [Danh sách]     │
│ ┌────────────┬──────┬──────┬──────┬──────┬──────┬──────┬──────┐            │
│ │ Nhân viên  │ T2 10│ T3 11│ T4 12│ T5 13│ T6 14│ T7 15│ CN 16│            │
│ │ Nguyễn Lan │09 Ngọc│     │      │      │      │09 Mai│      │            │
│ │ (sticky)   │+2 lịch│    │      │      │      │+1 lịch│     │            │
│ │ Trần Hà    │      │14 Hà │      │      │      │      │      │            │
│ └────────────┴──────┴──────┴──────┴──────┴──────┴──────┴──────┘            │
│ [7] Bấm một ngày: mở "Theo ngày" của ngày đó.                              │
└────────────────────────────────────────────────────────────────────────────┘
```

7. Hai chế độ xem: "Theo nhân viên" (cột nhân viên sticky bên trái + 7 ô ngày gọn, mỗi ô tối đa 3 chip rồi "+N lịch"; người phạm vi `own` chỉ thấy hàng của mình) và "Danh sách" (danh sách phẳng nhóm theo ngày). Bấm một ngày vẫn mở "Theo ngày" của ngày đó. "Số" là tổng lịch của ngày trong phạm vi người xem.

## Chờ duyệt (PC)

```
┌────────────────────────────────────────────────────────────────────────────┐
│ Chờ duyệt (2)                                                              │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ Chị Ngọc Anh · Peel da sinh học · 15/11 14:30 · Cơ sở Quận 1           │ │
│ │ Nguồn: link đặt lịch · gửi 09:12 · Mong muốn: Nguyễn Lan               │ │
│ │ [Chưa báo khách]                  [Từ chối] [Đề xuất giờ] [Duyệt...]   │ │
│ └────────────────────────────────────────────────────────────────────────┘ │
│ [8] Spa chưa có yêu cầu nào chờ duyệt.                                     │
└────────────────────────────────────────────────────────────────────────────┘
```

8. Sắp theo giờ hẹn gần nhất; lịch đã qua giờ bắt đầu vẫn hiện, nhãn "Quá giờ hẹn" (không tự đổi trạng thái, Q-43 (1)). Nhãn "Chưa báo khách" khi tin tự động không gửi được (US-BKG-12). Người không có `appointment.approve` vào `?tab=cho-duyet` → quay về "Theo ngày".

## Hộp thoại chi tiết + lịch sử

```
┌──────────────────────────────────────────────────────┐
│ [9] Peel da sinh học                 [Chờ duyệt]  [x]│
│ Khách: Chị Ngọc Anh · 09xx xxx 123 (che)             │
│ 15/11/2026 14:30-15:15 · Cơ sở Quận 1                │
│ Người làm: chưa gán · Tài nguyên: chưa gán           │
│ Ghi chú của khách: Da nhạy cảm.                      │
│ Ghi chú nội bộ: (chỉ người có quyền xem)             │
│ [10] Lịch sử                                         │
│  15/11 09:12 · Tạo từ link đặt lịch (khách)          │
│  15/11 09:30 · Chờ duyệt → Đề xuất giờ khác (Lan Anh)│
│ [11] [Sửa lịch] [Đề xuất giờ] [Từ chối] [Duyệt]      │
└──────────────────────────────────────────────────────┘
```

9. Tên khách theo `customer.view` (không xem được → "Khách"); SĐT luôn qua component che (`09xx xxx 123`), không có nút hiện đầy đủ ở đây. Giờ theo `Asia/Ho_Chi_Minh`, kèm giờ dọn phòng ở phần chi tiết (`blocked_until`).
10. Lịch sử đọc từ `appointment_status_history`: lúc, người (hoặc "Hệ thống", "Khách"), từ → tới, lý do theo mã (câu tiếng Việt, không lộ ghi chú nội bộ cho người không xem được).
11. Nút chỉ hiện khi cạnh hợp lệ **và** người xem đủ quyền theo `permissions.md` §7.2 mục 4: Duyệt / Đề xuất giờ / Từ chối / Sửa lịch cần `appointment.approve`; Check-in cần `appointment.approve` hoặc `appointment.create` phủ lịch **hoặc** người làm được gán; Vắng mặt, Hủy cần `appointment.approve` hoặc `appointment.create` phủ lịch; Đang làm, Hoàn thành chỉ người làm được gán hoặc `appointment.approve`. Hủy bắt buộc lý do; Vắng mặt chỉ sau giờ bắt đầu. Khi được phép Hủy có thêm nút "Xóa lịch hẹn" (xác nhận nhanh, `notifyCustomer: false`): cùng trạng thái `cancelled`, lịch sử/audit được giữ nhưng không gửi thông báo cho khách. Hoàn thành mở thêm ô ghi chú buổi làm khi có `customer.clinical.note` và đồng ý hiệu lực (US-BKG-14); thiếu thì vẫn hoàn thành được, không có ô ghi chú. Cạnh sai → `INVALID_TRANSITION` 409, hộp thoại tải lại trạng thái hiện tại.

## Khối duyệt (Duyệt...)

```
┌──────────────────────────────────────────────────────┐
│ Duyệt lịch · Peel da sinh học · 15/11 14:30          │
│ [12] Người làm (có kỹ năng)                          │
│  (•) Nguyễn Lan      ● Rảnh                          │
│  ( ) Trần Hà         ○ Bận 14:00-15:00               │
│ [13] Phòng/giường  [Phòng 2 ▾]  (khi dịch vụ cần)    │
│ ⚠ Chưa chọn người làm.                               │
│                         [Hủy] [Xác nhận duyệt]       │
└──────────────────────────────────────────────────────┘
```

12. Danh sách người có kỹ năng của dịch vụ ở cơ sở, kèm rảnh/bận ở đúng khung giờ (API US-BKG-04, không tính chính lịch này). Mặc định chọn sẵn người làm đã đặt trên lịch để duyệt giữ đúng người đó; người bận hiện nhưng chọn được chỉ khi server báo còn hợp lệ; mặc định không chọn được người bận.
13. Bắt buộc có người làm; tài nguyên bắt buộc khi dịch vụ cần. Server kiểm lại khả dụng trong transaction: `SLOT_TAKEN` → báo "Giờ này vừa có người đặt, chọn giờ khác", tải lại danh sách rảnh/bận; `VERSION_CONFLICT` → "Lịch vừa được người khác cập nhật" và tải lại; `PERFORMER_NOT_QUALIFIED`, `RESOURCE_IN_USE` hiện dưới ô tương ứng.

## Đề xuất giờ và Từ chối

```
┌──────────────────────────────────────────┐   ┌──────────────────────────────────────────┐
│ Đề xuất giờ khác                         │   │ Từ chối yêu cầu                          │
│ Giờ khách chọn: 15/11 14:30              │   │ [14] Lý do                               │
│ Ngày [15/11/2026]  Người [Nguyễn Lan ▾]  │   │ (•) Hết chỗ  ( ) Dịch vụ tạm ngưng       │
│ [15:30][16:00][ 16:30 ][17:00]           │   │ ( ) Không phù hợp  ( ) Khác              │
│ Giữ giờ đề xuất 24 giờ.                  │   │ Ghi chú nội bộ (tùy chọn, <= 300 ký tự)  │
│               [Hủy] [Gửi đề xuất]        │   │               [Hủy] [Từ chối]            │
└──────────────────────────────────────────┘   └──────────────────────────────────────────┘
```

14. Đề xuất: chỉ giờ trống từ API khả dụng; lưu riêng với giờ gốc; tin Zalo kèm link xác nhận gửi theo US-BKG-12. Khi `startMode = exact`, hộp thoại đề xuất có thêm cùng ô `Giờ cụ thể` và chịu cùng cổng lỗi như form tạo/sửa. Từ chối: lý do chọn trong danh sách (câu gửi khách theo mã lý do), ghi chú nội bộ không gửi khách; chỗ nhả ngay. Cả hai chỉ từ lịch `pending` (Đề xuất giờ khác chỉ đi tới Đã xác nhận/Đã hủy).

## Form tạo/sửa (`AppointmentForm`)

```
┌──────────────────────────────────────────────────────┐
│ Tạo lịch hẹn                                      [x]│
│ Khách hàng   [Tìm khách trong phạm vi của tôi ▾]     │
│ Cơ sở        [Cơ sở Quận 1 ▾]                        │
│ Dịch vụ      [Peel da sinh học ▾]                    │
│ Người làm    [Bất kỳ người phù hợp ▾]                │
│ Ngày [15/11/2026 📅]   [09:00][09:15][ 09:30 ]       │
│ Ghi chú nội bộ [_____________________________]      │
│ [15] [ ] Xác nhận luôn                               │
│ [Hủy]                              [Lưu lịch hẹn]    │
└──────────────────────────────────────────────────────┘
```

15. Khác demo: khách tìm trong phạm vi `appointment.create` của người tạo; giờ gợi ý là khung trống của API khả dụng (khung kín `disabled`, có nhãn đọc màn hình); ô "Xác nhận luôn" chỉ hiện với `appointment.approve` phủ cơ sở (Q-39 (b)); khi tích, người làm và tài nguyên bắt buộc. Người chỉ có `appointment.create` (Sale) luôn tạo `pending`; nút lưu ghi "Gửi chờ duyệt". Sửa lịch: không đổi được khách và cơ sở (US-BKG-17); gửi kèm `version`.
16. Biến thể "Giờ cụ thể" chỉ hiện khi `startMode = exact`: thêm `Giờ cụ thể [09:17]` (ô `time` 24h) dưới lưới gợi ý; giờ gợi ý vẫn theo bước cơ sở. Chế độ `step` ẩn ô này và mốc lệch bước không chọn được. Mọi kiểm tra ở server: `START_NOT_ON_STEP` (422), `SLOT_UNAVAILABLE`, `SLOT_TAKEN` hiện thông báo inline tại ô giờ, **giữ nguyên dữ liệu đã nhập**; `SLOT_TAKEN` chỉ tải lại lưới giờ. Thiếu quyền → 403 toast "Bạn không có quyền thực hiện thao tác này".

```
Biến thể "Giờ cụ thể" (khi startMode = exact):
┌──────────────────────────────────────────────────────┐
│ Ngày [15/11/2026 📅]   [09:00][09:15][ 09:30 ]       │
│ Giờ cụ thể [09:17]  (24h)                            │
│ ⚠ Giờ này không nằm trên bước đặt lịch.              │
└──────────────────────────────────────────────────────┘
```

### Trùng lịch: "Vẫn đặt"

```
┌──────────────────────────────────────────────────────┐
│ Trùng lịch                                           │
│ ⚠ Trùng với lịch của KTV Lan 09:00–10:00 (Phòng 1)   │
│ Lý do [ Chọn lý do ▾ ] (customer_request, …)         │
│ (•) customer_request ( ) parallel_service ( ) other  │
│ Lịch này sẽ chồng lên lịch khác.                     │
│                          [Quay lại] [Vẫn đặt]        │
└──────────────────────────────────────────────────────┘
```

17. Chỉ hiện khi `overlapPolicy = staff_override`, API báo trùng lịch và người dùng có `appointment.create`/`appointment.approve`/`appointment.update` trong phạm vi (không thêm quyền mới). Cảnh báo chỉ nêu người làm/phòng/giờ bị trùng, không tên/SĐT khách ngoài phạm vi. Lý do chọn mã cố định (ví dụ `customer_request`, `parallel_service`, `other`; danh sách cuối do S18-02 chốt), không nhập tay; chưa chọn lý do thì nút "Vẫn đặt" tắt.
18. Policy `block`: `SLOT_TAKEN` chỉ báo "Giờ này đã có người đặt". Hộp thoại này dùng chung cho tạo/sửa, duyệt và xác nhận đề xuất giờ; audit `appointment.overlap_override` (mã lý do + id lịch bị trùng, không PII). Lịch đã override mang nhãn "Đặt trùng" ở danh sách ngày/tuần và chi tiết, lấy từ phản hồi server. Trang công khai không bao giờ có hộp thoại này.

## Mobile 390 px (<= 40 cột)

```
┌──────────────────────────────────────┐
│ Lịch hẹn                  [+ Tạo]    │
│ [Ngày][Tuần][Chờ duyệt 2]            │
│ [<]  T7, 15/11/2026  [>]             │
│ ┌──────────────────────────────────┐ │
│ │ 09:00-10:00 · Nguyễn Lan         │ │
│ │ Chị Ngọc · Chăm sóc da           │ │
│ │ [Đã xác nhận]                    │ │
│ └──────────────────────────────────┘ │
│ ┌──────────────────────────────────┐ │
│ │ ▔▔▔ (sheet chi tiết)             │ │
│ │ Peel da sinh học  [Chờ duyệt]    │ │
│ │ [Từ chối] [Đề xuất] [Duyệt]      │ │
│ └──────────────────────────────────┘ │
│ Trang chủ  Chat  Khách  [Lịch]  ...  │
└──────────────────────────────────────┘
```

Theo ngày thành danh sách dọc theo giờ (không cột người làm; thêm tên người làm trong thẻ). Theo tuần dùng bộ chọn ngày (dãy chip `[T2 10]…[CN 16]`) và agenda dọc cho ngày đang chọn, không dùng dải ngang cuộn. Chi tiết, Duyệt, Đề xuất, Từ chối, Form là bottom sheet (khung `app-shell.md`); nút chính cuối sheet, vùng chạm >= 44 px. Mục "Lịch" ở thanh dưới có số chờ duyệt.

```
┌──────────────────────────────────────┐
│ [<] Tuần 10–16/11 [>]                │
│ [T2 10][T3 11][T4 12][T5]…           │
│ (chip đã chọn tô đậm)                │
│ ── Thứ Ba, 11/11 ──                  │
│ 09:00 KTV Lan · Chị Ngọc             │
│       Chăm sóc da  [Đã xác nhận]     │
│ 14:00 KTV Hà · Chị Mai               │
│       Peel da      [Đặt trùng]     │
└──────────────────────────────────────┘
```

## Người chỉ `own` (KTV, Bác sỹ)

Một cột của mình; không tab "Chờ duyệt", không nút "Tạo lịch hẹn"; thẻ chỉ dùng nút Check-in / Đang làm / Hoàn thành cho lịch được gán (US-BKG-14); không có "Sửa lịch", "Duyệt", "Từ chối". Tên khách theo `customer.view` của họ; không xem được → "Khách".

## Trạng thái rỗng, tải, lỗi

- Tải: khung xương theo bố cục tab (Theo tuần/Danh sách: khung xương hàng tuần hoặc hàng danh sách); thao tác ghi tắt nút và hiện vòng quay.
- Rỗng: "Không có lịch nào trong ngày này." (Theo ngày/tuần); "Tuần này chưa có lịch." (Theo tuần/Danh sách); "Chưa có yêu cầu nào chờ duyệt." (Chờ duyệt).
- Lỗi tải: thông báo + "Thử lại", giữ ngày/tab đang chọn. Mất quyền `appointment.view` (403) khi đang xem tuần/danh sách → về màn hình 403 chung, không hiện dữ liệu cũ.
- `SLOT_TAKEN` (giữ dữ liệu form), `START_NOT_ON_STEP`/`SLOT_UNAVAILABLE` (inline, giữ dữ liệu), `VERSION_CONFLICT` (tải lại bản mới, hỏi áp lại thay đổi), `INVALID_TRANSITION` (tải lại trạng thái), mất quyền giữa chừng → 404/403 và đóng hộp thoại.
- Realtime: danh sách và số chờ duyệt cập nhật khi có sự kiện; người ngoài phạm vi không nhận (bất biến 2).

## Biến thể theo quyền

| Vai trò (template) | Thấy | Làm được |
| --- | --- | --- |
| Chủ sở hữu (`all`) | mọi cơ sở, tab Chờ duyệt | tạo (kể cả "Xác nhận luôn"), duyệt, đề xuất, từ chối, sửa/dời, check-in, hủy, vắng mặt, hoàn thành |
| Quản lý (`branch`) | lịch cơ sở được gán, tab Chờ duyệt | như Chủ sở hữu trong cơ sở của mình |
| Sale (`assigned`) | lịch của khách mình phụ trách | tạo (luôn `pending`), check-in, hủy, vắng mặt lịch khách mình; không duyệt |
| KTV, Bác sỹ (`own`) | lịch mình làm | Check-in, Đang làm, Hoàn thành lịch mình được gán; không tạo, không duyệt |
| Không có `appointment.view` | không có mục menu "Lịch hẹn" | gọi API trực tiếp → 403 |

Bảng này chỉ minh họa theo template hiện tại; quyền thật lấy từ `/api/me` và server kiểm từng request (`permissions.md` §7.2).
