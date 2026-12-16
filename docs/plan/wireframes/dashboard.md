# Wireframe: Tổng quan và Báo cáo

Brief: §8, §9, §10 · Story: US-SHF-10, US-SHF-11, US-BKG-21, US-CMP-23 · Vai trò: mọi nhân viên, thẻ theo quyền và phạm vi server · Cập nhật: 2026-11-26

**Đề xuất S18-01, chờ chủ dự án duyệt.**

**Chuẩn hình ảnh:** đầu trang và thẻ theo `appointments.md`; tham khảo bố cục `docs/design/demo/src/pages/Dashboard.tsx` (`Dashboard`, `Reports`) với thẻ/số liệu theo Q-29 (a), Q-30 (a), S7 thêm Q-65 (1a). Khung chung theo `app-shell.md`.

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
│ ┌────────────────────────────────────┐                                               │
│ │ [13] Lịch từ campaign              │                                               │
│ │ [01/11/2026]–[15/11/2026]           │                                               │
│ │ 3 phát sinh · 2 đã hoàn thành      │                                               │
│ └────────────────────────────────────┘                                               │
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

### Ưu tiên xử lý và Lịch tiếp theo (S18-10)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [14] Tin cần trả lời 4 · Lịch hôm nay 12 · Chờ duyệt 2 · Khách mới 3               │
├──────────────────────────────────────────┬───────────────────────────────────────────┤
│ Ưu tiên xử lý                            │ Lịch tiếp theo                            │
│ [15] Chờ duyệt       · 2 · [Mở chờ duyệt]│ 09:00 · Chị Ngọc · Chăm sóc da · Lan      │
│ [16] Lịch chưa nhận  · 2 · [Mở danh sách]│        [Đã xác nhận]                      │
│ [17] Cần xử lý       · 2 · [Mở lịch hẹn] │ 09:30 · Chị Mai · Peel da · Hà            │
│                                          │        [Đang làm]                         │
│                                          │ 10:00 · Chị An · Chăm sóc da · Chưa gán   │
│                                          │        [Chờ duyệt]                        │
│                                          │ [Xem tất cả lịch hôm nay]                 │
└──────────────────────────────────────────┴───────────────────────────────────────────┘
```

14. Hàng metric gọn lấy đúng các thẻ/số dashboard hiện có (không thêm số mới). Hai panel đặt cạnh nhau trên PC.
15. **Ưu tiên xử lý** chỉ dựng từ dữ liệu dashboard đã trả (`GET /dashboard` các thẻ + thông báo tồn kho), thứ tự cố định, chỉ dòng count > 0, tối đa 5 dòng, không bịa số. Mỗi dòng tự ẩn nếu thiếu quyền của nó (dòng duyệt/chờ duyệt cần cả `appointment.view` + `appointment.approve`); không còn dòng nào thì ẩn panel.
16. **Lịch tiếp theo**: lịch hôm nay trạng thái `confirmed`/`checked_in`/`in_progress`, sắp theo giờ bắt đầu, qua `GET /appointments` hiện có (cần `appointment.view`, server lọc phạm vi); tên/SĐT theo DTO đã che và phạm vi người xem; không thêm endpoint/trường mới; thiếu `appointment.view` thì ẩn panel (không hiện số 0 giả). Bấm dòng mở chi tiết; ngoài phạm vi → 404.
17. **Doanh thu thu hôm nay (S20-02, [T4](../decisions/2026-12-16-customer-orders-payments.md))**: đặt vào đúng vị trí "Doanh thu dự kiến" của demo nhưng đổi nhãn; tổng thu − đảo hôm nay theo phạm vi người dùng, chỉ với `customer.payment`; bấm mở Báo cáo › Doanh thu; thiếu quyền thì thẻ không hiện (không số 0 giả). Mở lại Q-29 ở đúng phần này — tiền thu thật, không ước tính theo giá lịch.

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
│ ┌────────────────────────────────────┐                                               │
│ │ [13] Lịch từ campaign              │                                               │
│ │ 3 phát sinh · 2 đã hoàn thành      │                                               │
│ └────────────────────────────────────┘                                               │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

10. Cần `report.view`; bộ lọc khoảng ngày, cơ sở và người làm chỉ thu hẹp dữ liệu được server cho phép. Người có scope `own` chỉ thấy lịch `a.performer_user_id = :me` và ca `s.user_id = :me`. Không hiển thị tên khách, dữ liệu da/sức khỏe hoặc SĐT; không có chức năng xuất.
11. Giờ làm thực tế là tổng `check-in → hoàn thành` của lịch hoàn thành; giờ ca là tổng thời lượng ca trong khoảng đã chọn. Nhóm theo ngày/người làm chỉ trong phạm vi quyền.
12. Tỉ lệ vắng = `no_show / (completed + no_show)`. Lịch theo trạng thái dùng các nhóm không trùng nhau; khách duy nhất là số đếm, không có danh sách cá nhân.

S7 thêm đúng ô “Lịch từ campaign” vào Tổng quan và Báo cáo (US-CMP-23, Q-65 (1a)); các giới hạn doanh thu/kho theo Q-29 (a), Q-30 (a) — doanh thu **thật theo sổ thu** mở lại ở S20-02 ([T4](../decisions/2026-12-16-customer-orders-payments.md)), kho vẫn không có báo cáo.

13. Số lịch phát sinh + số đã hoàn thành trong khoảng ngày/cơ sở đã chọn, hiển thị giờ VN; Tổng quan mặc định hôm nay. Chỉ cộng campaign mà `campaign.create` hoặc `campaign.approve` phủ cơ sở (Q-65 (1a), `permissions.md` §7.8); thiếu quyền thì trường `campaignBookings` vắng khỏi phản hồi và ô không render. `report.view` vẫn cần để mở Báo cáo, riêng quyền này không đủ xem ô. Tính lịch qua link có mã campaign, tạo trong 7 ngày từ tin chứa link (Q-63 (a)); chỉ số tổng hợp. Theo ô trong demo `Dashboard.tsx` (`Reports`); khác demo: thêm số hoàn thành và ô tại Tổng quan theo US-CMP-23.
14. **Doanh thu theo thu + công nợ cuối kỳ (S20-02, [T4](../decisions/2026-12-16-customer-orders-payments.md))**: khối "Doanh thu" (tổng thu − đảo trong khoảng đã chọn, nhóm theo cơ sở thu) và "Công nợ cuối kỳ" (tổng nợ khách trong phạm vi, chỉ số, không tên khách — danh sách tên ở màn khách nợ của CRM, US-CUS-19); cần `report.view`, bộ lọc ngày/cơ sở như cũ; lọc nhân viên thu theo `customer.payment` phủ cơ sở.

## Mobile 390 px (≤ 40 cột)

```
+--------------------------------------+
| Tổng quan · T7, 15/11                |
| Tin cần trả lời 4 │ Lịch hôm nay 12  |
| Chờ duyệt 2       │ Khách mới 3      |
| Ưu tiên xử lý                        |
| Chờ duyệt · 2        [Mở chờ duyệt]  |
| Lịch chưa nhận · 2   [Mở danh sách]  |
| Cần xử lý · 2        [Mở lịch hẹn]   |
| Lịch tiếp theo                       |
| 09:00 Ngọc · Chăm sóc da · Lan       |
| 09:30 Mai · Peel da · Hà             |
| 10:00 An · Chăm sóc da · Chưa gán    |
| [Xem tất cả lịch hôm nay]            |
| Lịch từ campaign · 3 phát sinh       |
| Chat · Khách · Lịch · Thêm           |
+--------------------------------------+
```

Thẻ metric xếp 2 thẻ mỗi hàng; Ưu tiên xử lý hiện tối đa 3 dòng, Lịch tiếp theo tối đa 3 dòng (bấm mở hộp thoại/sheet). Thẻ không có quyền không render. Báo cáo dùng bộ chọn ngày/cơ sở/người làm dạng sheet, kết quả thành các thẻ gọn; không có biểu đồ cần cuộn ngang.

## Trạng thái rỗng, tải, lỗi

- Tải: skeleton chỉ cho những thẻ được phép; không nháy các thẻ ẩn. Mỗi panel có skeleton riêng.
- Tổng quan không có việc cần làm: “Bạn đã hoàn thành các việc hôm nay.”; Ưu tiên xử lý rỗng cùng câu đó. Lịch tiếp theo rỗng: “Hôm nay chưa có lịch.”; báo cáo không có dữ liệu: “Không có dữ liệu trong khoảng ngày này.”
- Lỗi API: “Không tải được dữ liệu.” và “Thử lại”; giữ bộ lọc. Lỗi riêng Lịch tiếp theo: “Không tải được lịch tiếp theo. [Thử lại]” không chặn metric hay panel khác.
- Mất quyền giữa chừng: 403 nếu thiếu quyền chức năng; 404 khi đối tượng hoặc cơ sở ngoài phạm vi; 403/404 ẩn panel đó. Bộ đếm và thẻ được tải lại theo quyền hiện tại.

## Biến thể theo quyền

| Quyền | Thẻ / dữ liệu hiển thị |
| --- | --- |
| `chat.view` | Tin cần trả lời trong phạm vi hội thoại |
| `appointment.view` | Lịch hôm nay trong phạm vi lịch hẹn; panel Lịch tiếp theo |
| `appointment.approve` | Lịch chờ duyệt, lịch cần xử lý, dòng duyệt trong Ưu tiên xử lý (cần thêm `appointment.view`) |
| `shift.manage` | Nghỉ chờ duyệt trong phạm vi cơ sở |
| `customer.view` | Số khách mới, không tên |
| `channel.view` | Cảnh báo kết nối ở cơ sở được xem |
| `report.view` | `/bao-cao` và số liệu đúng scope `own`/`branch`/`all` |
| `campaign.create` hoặc `campaign.approve` | “Lịch từ campaign” ở Tổng quan/Báo cáo, chỉ campaign trong phạm vi; không quyền thì không render |
| Panel Ưu tiên xử lý | Chỉ dòng đủ quyền của dữ liệu nền (`GET /dashboard` + thông báo tồn kho); không có dòng nào thì ẩn panel |
| Panel Lịch tiếp theo | Cần `appointment.view`; thiếu quyền thì ẩn panel, không hiện số 0 giả |
| Không có quyền cho thẻ | Thẻ không hiện; không hiện số 0 giả |

## Truy vết story → khối

| Story | Khối wireframe |
| --- | --- |
| US-SHF-10 | Báo cáo [10–12] |
| US-SHF-11 | Tổng quan [1–9] |
| US-SHF-11 (S18-10) | Ưu tiên xử lý và Lịch tiếp theo [14–17] |
| US-BKG-21 | “Cần xử lý” [9] |
| US-CMP-23 | “Lịch từ campaign” ở Tổng quan và Báo cáo [13] |
