# Wireframe: Tổng quan và Báo cáo

Brief: §8, §9 · Story: US-SHF-10, US-SHF-11, US-BKG-21 · Vai trò: mọi nhân viên, thẻ theo quyền và phạm vi server · Cập nhật: 2026-11-20

**Chuẩn hình ảnh:** đầu trang và thẻ theo `appointments.md`; tham khảo bố cục `docs/design/demo/src/pages/Dashboard.tsx` (`Dashboard`, `Reports`) nhưng không dùng các thẻ hoặc số liệu ngoài quyết định Q-29 (a), Q-30 (a). Khung chung theo `app-shell.md`.

**Route:** Tổng quan `/`; Báo cáo `/bao-cao`. Bấm thẻ mở màn hình liên quan với bộ lọc ngày/cơ sở/phạm vi đã chọn. Thẻ không có quyền **không hiện**, không thay bằng số 0.

## Tổng quan (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [1] Tổng quan · Thứ bảy, 15/11/2026                         [Lịch của tôi]           │
│ Việc cần làm hôm nay trong phạm vi bạn được xem                                       │
│ ┌───────────────────┐ ┌───────────────────┐ ┌───────────────────┐                    │
│ │ [2] Tin cần trả lời│ │ [3] Lịch hôm nay  │ │ [4] Chờ duyệt     │                    │
│ │ 4                 │ │ 12                │ │ 2                 │                    │
│ │ [Mở hộp chat]     │ │ [Mở lịch hẹn]     │ │ [Mở chờ duyệt]    │                    │
│ └───────────────────┘ └───────────────────┘ └───────────────────┘                    │
│ ┌───────────────────┐ ┌───────────────────┐ ┌───────────────────┐                    │
│ │ [5] Nghỉ chờ duyệt│ │ [6] Khách mới     │ │ [7] Zalo cần xem  │                    │
│ │ 1                 │ │ 3                 │ │ 1                 │                    │
│ │ [Mở yêu cầu]      │ │ [Mở khách hàng]   │ │ [Mở kết nối]      │                    │
│ └───────────────────┘ └───────────────────┘ └───────────────────┘                    │
│ [8] Lịch chưa nhận trước 2 giờ · 2                         [Mở danh sách]            │
│ [9] Cần xử lý · 2 lịch bị ảnh hưởng                       [Mở lịch hẹn]             │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

1. Tổng quan rút gọn theo Q-29 (a), một API tải thẻ đã được lọc phía server; không có nội dung khách trên màn khóa.
2. Tin chưa trả lời/SLA chỉ với `chat.view`, theo phạm vi hội thoại. Bấm thẻ mở hộp chat đã lọc.
3. Lịch hôm nay chỉ với `appointment.view`; số đếm chỉ lịch trong phạm vi người dùng.
4. Chờ duyệt chỉ khi có `appointment.approve`; số và danh sách cùng phạm vi cơ sở.
5. Nghỉ chờ duyệt chỉ khi có `shift.manage`, số lượng chỉ yêu cầu ở cơ sở người dùng quản lý.
6. Khách mới 7 ngày chỉ khi có `customer.view`; thẻ không hiện tên khách.
7. Cảnh báo kết nối Zalo chỉ khi có `channel.view`, trong phạm vi cơ sở.
8. “Lịch chưa nhận trước 2 giờ” chỉ gồm lịch `confirmed` của người dùng hiện tại, được gán nhưng chưa xác nhận `performer_ack_at`; bấm mở danh sách đã lọc, không tạo push mới.
9. “Cần xử lý” theo US-BKG-21 gồm lịch `pending`, `confirmed`, `checked_in` ngoài ca/trong nghỉ đã duyệt tại cơ sở `use_shifts = true`. Chỉ người có `appointment.approve` phủ cơ sở thấy; mở danh sách với hành động đổi người làm, dời giờ, đề xuất giờ khác. Không có nút hủy, không tự sửa lịch.

## Báo cáo (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [10] Báo cáo                                                                          │
│ Khoảng ngày [01/11/2026]–[15/11/2026]  Cơ sở [Tất cả trong phạm vi ▾]               │
│ Người làm [Tất cả trong phạm vi ▾]                                     [Áp dụng]     │
│ ┌───────────────────┐ ┌───────────────────┐ ┌───────────────────┐                    │
│ │ Lịch theo trạng thái││ Khách duy nhất   │ │ Giờ làm thực tế   │                    │
│ │ Chờ 2 · Xác nhận 12││ 28                │ │ 86 giờ            │                    │
│ │ Hoàn thành 48     ││                   │ │                   │                    │
│ └───────────────────┘ └───────────────────┘ └───────────────────┘                    │
│ ┌──────────────────────────────┐ ┌──────────────────────────────┐                    │
│ │ [11] Giờ ca: 104             │ │ [12] Tỉ lệ vắng: 3,2%        │                    │
│ │ Theo ngày và người làm       │ │ Vắng / (hoàn thành + vắng)  │                    │
│ └──────────────────────────────┘ └──────────────────────────────┘                    │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

10. Cần `report.view`; bộ lọc khoảng ngày, cơ sở và người làm chỉ thu hẹp dữ liệu được server cho phép. Người có scope `own` chỉ thấy lịch `a.performer_user_id = :me` và ca `s.user_id = :me`. Không hiển thị tên khách, dữ liệu da/sức khỏe hoặc SĐT; không có chức năng xuất.
11. Giờ làm thực tế là tổng `check-in → hoàn thành` của lịch hoàn thành; giờ ca là tổng thời lượng ca trong khoảng đã chọn. Nhóm theo ngày/người làm chỉ trong phạm vi quyền.
12. Tỉ lệ vắng = `no_show / (completed + no_show)`. Lịch theo trạng thái dùng các nhóm không trùng nhau; khách duy nhất là số đếm, không có danh sách cá nhân.

Không có doanh thu, kho hay campaign trong Tổng quan hoặc Báo cáo (Q-29 (a), Q-30 (a)); không có dữ liệu doanh thu.

## Mobile 390 px (≤ 40 cột)

```
+--------------------------------------+
| Tổng quan · T7, 15/11 |
| Tin cần trả lời · 4 |
| [Mở hộp chat] |
| Lịch hôm nay · 12 |
| [Mở lịch hẹn] |
| Chờ duyệt · 2 |
| [Mở chờ duyệt] |
| Lịch chưa nhận · 2 |
| Cần xử lý · 2 |
| [Mở danh sách] |
| Chat · Khách · Lịch · Thêm |
+--------------------------------------+
```

Thẻ xếp một cột, bấm mở màn hình lọc sẵn. Thẻ không có quyền không render. Báo cáo dùng bộ chọn ngày/cơ sở/người làm dạng sheet, kết quả thành các thẻ gọn; không có biểu đồ cần cuộn ngang.

## Trạng thái rỗng, tải, lỗi

- Tải: skeleton chỉ cho những thẻ được phép; không nháy các thẻ ẩn.
- Tổng quan không có việc cần làm: “Bạn đã hoàn thành các việc hôm nay.”; báo cáo không có dữ liệu: “Không có dữ liệu trong khoảng ngày này.”
- Lỗi API: “Không tải được dữ liệu.” và “Thử lại”; giữ bộ lọc.
- Mất quyền giữa chừng: 403 nếu thiếu quyền chức năng; 404 khi đối tượng hoặc cơ sở ngoài phạm vi. Bộ đếm và thẻ được tải lại theo quyền hiện tại.

## Biến thể theo quyền

| Quyền | Thẻ / dữ liệu hiển thị |
| --- | --- |
| `chat.view` | Tin cần trả lời trong phạm vi hội thoại |
| `appointment.view` | Lịch hôm nay trong phạm vi lịch hẹn |
| `appointment.approve` | Lịch chờ duyệt và lịch cần xử lý trong phạm vi cơ sở |
| `shift.manage` | Nghỉ chờ duyệt trong phạm vi cơ sở |
| `customer.view` | Số khách mới, không tên |
| `channel.view` | Cảnh báo kết nối ở cơ sở được xem |
| `report.view` | `/bao-cao` và số liệu đúng scope `own`/`branch`/`all` |
| Không có quyền cho thẻ | Thẻ không hiện; không hiện số 0 giả |

## Truy vết story → khối

| Story | Khối wireframe |
| --- | --- |
| US-SHF-10 | Báo cáo [10–12] |
| US-SHF-11 | Tổng quan [1–9] |
| US-BKG-21 | “Cần xử lý” [9] |
