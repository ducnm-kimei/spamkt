# Wireframe: Lịch của tôi

Brief: §8, §9 · Story: US-SHF-12, US-BKG-20 · Vai trò: KTV/Bác sỹ và nhân viên được gán lịch (trang này tự lọc dữ liệu của người dùng hiện tại) · Cập nhật: 2026-11-20

**Chuẩn hình ảnh:** danh sách lịch trên mobile theo `appointments.md` “Mobile 390 px”, phần ca theo `shifts.md`; desktop là màn phụ, ưu tiên nội dung và thao tác một chạm. Khung app theo `app-shell.md`.

**Route:** `/lich-cua-toi`; push `appointment_assigned` mở `/lich-cua-toi?appointment=<uuid>` và cuộn/mở đúng lịch sau khi kiểm quyền.
Bố cục dải tuần + agenda của S21-04: xem [my-schedule.md](my-schedule.md).

## Lịch hôm nay (PC phụ)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ [1] Lịch của tôi · Thứ bảy, 15/11/2026                         [Hôm nay]     │
│ [2] Ca hôm nay: Sáng 08:00–12:00 · Chiều 13:00–17:00                        │
│ ┌────────────────────────────────────────────────────────────────────────┐   │
│ │ [3] 09:00–10:00 · Peel da · Phòng 2 · [Đã xác nhận]     [Đã nhận]      │   │
│ │ Khách: Chị Ngọc · 09xx xxx 123 · SĐT che                              │   │
│ │                                                                        │   │
│ │ [4] 10:30–11:15 · Chăm sóc da · Phòng 1 · [Đang làm]                   │   │
│ │ Khách: Khách · 09xx xxx 456 · SĐT che                                 │   │
│ └────────────────────────────────────────────────────────────────────────┘   │
│ [5] Ca ngày mai: Chiều 13:00–17:00                                           │
│ [6] Chi tiết lịch · dịch vụ, giờ, phòng, trạng thái · không có da/sức khỏe   │
└──────────────────────────────────────────────────────────────────────────────┘
```

1. Ngày hôm nay theo `Asia/Ho_Chi_Minh`; điều hướng ngày chỉ hiển thị lịch của chính người dùng.
2. Ca hôm nay và ngày mai được tải trong phạm vi `shift.view` hiệu lực (`branch` cho KTV/Bác sỹ theo template mặc định); trang “Lịch của tôi” lọc và chỉ hiển thị ca của chính người dùng. Ngày không có ca đã xếp và có nghỉ hiện “Bạn nghỉ hôm nay”.
3. Lịch sắp theo giờ, chỉ lịch có `a.performer_user_id = :me`. Nút “Đã nhận” cần `appointment.view` phủ lịch và là người làm được gán; ghi mốc một lần, bấm lại không đổi mốc. Dời giờ/đổi người làm sẽ yêu cầu xác nhận lại.
4. Nút trạng thái chỉ hiện theo quyền và cạnh hợp lệ của S4: người làm được gán có thể “Đang làm”/“Hoàn thành”; các nút khác chỉ khi quyền tương ứng cho phép. Gửi trạng thái sai → 409 `INVALID_TRANSITION`.
5. Hiện ca ngày mai để chuẩn bị; với ngày nghỉ tương ứng ghi rõ “Bạn nghỉ ngày mai”.
6. Không hiện dữ liệu da/sức khỏe hoặc ghi chú lâm sàng. Tên khách theo `customer.view`; không có quyền thì “Khách”. SĐT được che (`09xx xxx 123`) nếu thiếu `customer.phone.full`.

## Mobile 390 px (≤ 40 cột)

```
+--------------------------------------+
| Lịch của tôi |
| Hôm nay · T7, 15/11 |
| Ca sáng · 08:00–12:00 |
| 09:00–10:00 · Peel da |
| Chị Ngọc · 09xx xxx 123 |
| Phòng 2 · Xác nhận |
| [Đã nhận] |
| 10:30 · Chăm sóc da |
| Khách · 09xx xxx 456 |
| Phòng 1 · Đang làm |
| Ngày mai · Ca chiều |
| 13:00–17:00 |
| Chat · Khách · Lịch · Thêm |
+--------------------------------------+
```

Mobile là màn chính từ mục dưới “Lịch”; nội dung thành danh sách theo giờ, nút “Đã nhận” dễ chạm. Bấm thông báo `appointment_assigned` mở đúng lịch sau khi tải quyền mới nhất. Bottom sheet chi tiết có nút hành động ở đáy, không chứa dữ liệu nhạy cảm.

## Trạng thái rỗng, tải, lỗi

- Không có lịch hôm nay nhưng có ca: “Hôm nay bạn chưa có lịch hẹn.”; ngày nghỉ: “Bạn nghỉ hôm nay.”
- Không có ca hôm nay: ghi “Chưa xếp ca hôm nay”; ca ngày mai vẫn hiện nếu có.
- Tải: skeleton từng thẻ, không hiển thị dữ liệu tạm của người khác.
- Lỗi tải: “Không tải được lịch của bạn.”, nút “Thử lại”. `NOT_FOUND` khi lịch không còn trong phạm vi; đóng chi tiết và tải lại danh sách.
- Mất quyền hoặc lịch được gán cho người khác: không hiển thị, không phát realtime/push ngoài phạm vi.

## Biến thể theo quyền

| Người dùng | Thấy | Thao tác |
| --- | --- | --- |
| KTV/Bác sỹ (template: `appointment.view` own, `shift.view` branch) | Trên màn này chỉ lịch được gán và ca của mình; `shift.view` branch vẫn cho phép xem ca cả cơ sở ở màn Lịch làm việc | “Đã nhận”, trạng thái theo quyền S4 |
| Nhân viên không có ca/lịch | Chỉ màn rỗng của chính mình | Không có thao tác quản lý |
| Quản lý/Chủ sở hữu | Lịch cá nhân nếu có lịch được gán | Không mở lịch hay ca của người khác từ trang này |
| Không có quyền xem lịch | Không có dữ liệu lịch; API kiểm quyền | 403 nếu thiếu quyền chức năng |

## Truy vết story → khối

| Story | Khối wireframe |
| --- | --- |
| US-SHF-12 | Lịch hôm nay [1–6], mobile, rỗng/tải/lỗi |
| US-BKG-20 | Nút “Đã nhận” [3], mở từ push `appointment_assigned` |
