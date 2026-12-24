# Wireframe: Lịch làm việc, nghỉ và nhắc lịch

Brief: §8, §9 · Story: US-SHF-01…12; US-BKG-19, US-BKG-21 · Vai trò: Chủ sở hữu, Quản lý, nhân viên (mục theo quyền; own chỉ có ở role tùy chỉnh) · Cập nhật: 2026-11-20 (S18-11: lưới tuần sticky, bộ chọn ngày + agenda)

**Đề xuất S18-01, chờ chủ dự án duyệt.**

**Chuẩn hình ảnh:** bố cục lưới từ `docs/design/demo/src/pages/Appointments.tsx` (`Shifts`); đầu trang, hộp thoại và trạng thái theo `appointments.md`; khung chung theo `app-shell.md`. Lưới desktop có cột người làm, hàng giờ; ngoài ca màu xám, nghỉ có nhãn, lịch có nền theo trạng thái kèm nhãn chữ. Mobile dùng danh sách theo ngày, không thu nhỏ lưới.

**Route:** Lịch `/lich-lam-viec?tab=ngay|tuan|nguoi&date=YYYY-MM-DD`; nghỉ `/lich-lam-viec?tab=nghi`; mẫu ca `/cai-dat/ca-lam`. Bộ chọn cơ sở chỉ lọc dữ liệu trong phạm vi được cấp.

## Theo ngày (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [1] Lịch làm việc   [Ngày] [Tuần] [Theo người] [Nghỉ]     [15/11/2026] [Cơ sở ▾]      │
│ [2] [<] Ngày 15/11 [>] [Hôm nay]   [Ca] [Xếp ca] [Sao chép tuần trước]              │
│ ┌──────────────────┬──────────────────┬──────────────────┬──────────────────┐       │
│ │ [3] Giờ          │ Nguyễn Lan       │ Trần Hà          │ Lê Mai           │       │
│ ├──────────────────┼──────────────────┼──────────────────┼──────────────────┤       │
│ │ 08:00–09:00      │ [4] Sáng         │ Ngoài ca         │ Nghỉ             │       │
│ │ 09:00–10:00      │ Peel · [Đã xác nhận]│ [5] Ngoài ca │ Nghỉ             │       │
│ │ 10:00–11:00      │ Chăm sóc · [Chờ duyệt]│ [Đang làm]  │ Nghỉ             │       │
│ │ 11:00–12:00      │ Sáng             │ Ngoài ca         │ Nghỉ             │       │
│ │ 13:00–14:00      │ Ngoài ca         │ Chiều · [Rảnh]   │ [6] Nghỉ phép    │       │
│ └──────────────────┴──────────────────┴──────────────────┴──────────────────┘       │
│ [7] Cần xử lý (2 lịch bị ảnh hưởng)                                  [Mở danh sách] │
│ [8] Chưa có ca trong 14 ngày: 2 người       [Cấu hình tính khả dụng theo ca]       │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

1. Chế độ ngày/tuần/theo người/nghỉ. Bộ lọc nhân viên và cơ sở không cấp thêm phạm vi. `shift.view` `branch` xem ca của cả cơ sở được cấp; `own` chỉ xem ca của chính người dùng và chỉ áp dụng khi role được cấp scope tùy chỉnh đó.
2. Ngày, điều hướng và hành động theo quyền. Người có `shift.manage` được xếp ca; có thể sao chép tuần trước hoặc lặp ca cho tối đa 12 tuần. Ngày đã có ca được bỏ qua, liệt kê, không ghi đè.
3. Cột là người làm; hàng là giờ địa phương `Asia/Ho_Chi_Minh`. Có bộ lọc theo mẫu/nhân viên. Màu trạng thái luôn kèm chữ và không là tín hiệu duy nhất.
4. Ca theo mẫu hiển thị tên và từng đoạn giờ. Bấm ô mở hộp thoại gán/sửa ca; thay ca kiểm trùng toàn tenant. Kéo lịch `pending`/`confirmed` để đổi người hoặc giờ; ô không hợp lệ nêu lý do, lỗi thì lịch trở về vị trí cũ. Bàn phím có hành động “Dời tới…” thay cho kéo-thả.
5. Ngoài ca nền xám. Ca không có lịch hiện “Rảnh”; lịch hiện trạng thái, giờ và dịch vụ. Tên khách chỉ hiện theo `customer.view`; SĐT luôn che theo quyền.
6. Nghỉ đã duyệt có nhãn “Nghỉ phép”; nghỉ đang chờ được đánh dấu riêng. Chọn dòng mở yêu cầu và danh sách lịch bị ảnh hưởng.
7. “Cần xử lý” (US-BKG-21) chỉ cho người có `appointment.approve` phủ cơ sở của lịch; mỗi lịch có hành động “Đổi người làm”, “Dời giờ”, “Đề xuất giờ khác”. Không có nút hủy và ca/nghỉ đổi không tự hủy hay đổi lịch.
8. Công tắc `branch_booking_settings.use_shifts` cần `booking.settings` phủ cơ sở. Mặc định tắt; trước khi bật cảnh báo số ngày trong 14 ngày tới chưa có ca cho nhân viên đang hoạt động. Bật/tắt không đổi lịch đã nhận.

## Theo tuần và theo người (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [9] Tuần 10/11–16/11  [<] [>]  [Lặp lại N tuần ▾]  [Sao chép tuần trước]             │
│ ┌────────────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┐  cuộn ngang trong khung    │
│ │ Nhân viên  │T2 10│T3 11│T4 12│T5 13│T6 14│T7 15│CN 16│  ← tiêu đề sticky          │
│ │ Nguyễn Lan │ S·3 │ S·2 │Nghỉ │ S·1 │ Cả  │ S·4 │     │  ← cột nhân viên sticky    │
│ │ Trần Hà    │ C   │ C   │ Nghỉ│ S   │ S·2 │ Cả  │ Nghỉ│  T7 15 = hôm nay, tô đậm  │
│ └────────────┴─────┴─────┴─────┴─────┴─────┴─────┴─────┘                             │
│ [10] Chọn ô để gán mẫu ca; tab Theo người lọc một nhân viên và hiện dòng thời gian.  │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

9. Lưới tuần có hàng tiêu đề sticky, cột nhân viên sticky bên trái, 7 cột ngày `T2…CN` (hôm nay tô đậm). Ô gọn: `S` sáng, `C` chiều, `Cả ngày`, `Nghỉ`, ô trống = chưa có ca, kèm số lịch (vd `S·3`). Chỉ cuộn ngang bên trong khung bảng khi màn hình dưới `xl`; hàng = người trong phạm vi, scope `own` chỉ thấy hàng của mình. “Theo người” chọn một người và xếp đoạn ca theo giờ. “Lặp lại N tuần” giới hạn 12 tuần, bỏ qua ngày đã có ca.
10. Thao tác gán ca cần `shift.manage` phủ cơ sở; kéo-thả để đổi người/giờ chỉ trên desktop (mobile có “Dời tới…”). Chỉ người có `shift.view` scope `own` (role tùy chỉnh) bị giới hạn ở hàng/dòng của mình; không thể gán hoặc sửa ca người khác nếu thiếu `shift.manage`. `use_shifts` mặc định tắt; bật/tắt không đổi lịch đã nhận.

### Máy tính bảng và điện thoại (< lg)

```
┌──────────────────────────────────────┐
│ Tuần 10/11–16/11        [<] [>]      │
│ [T2 10][T3 11][T4 12][T5]… (snap)    │
│ Số lịch: 3 2 0 4 1 2 0               │
├──────────────────────────────────────┤
│ Thứ Ba, 11/11                        │
│ Nguyễn Lan · Sáng 08:00–12:00        │
│  09:00 Peel · [Đã xác nhận]          │
│  10:00 Chăm sóc · [Chờ duyệt]        │
│ Trần Hà · Ngoài ca                   │
│ Lê Mai · Nghỉ phép                   │
└──────────────────────────────────────┘
```

- Bộ chọn ngày dạng chip `[T2 10]…[CN 16]`, cuộn ngang `scroll-snap`, chip đã chọn tô đậm; hai nút tuần `[<] [>]`; hàng đếm lịch theo từng ngày.
- Agenda dọc cho ngày đang chọn, mỗi nhân viên một khối: tên, ca/giờ, trạng thái ngoài ca/nghỉ, lịch của ngày theo giờ. Không thu nhỏ lưới tuần.

## Hộp thoại gán ca, mẫu ca và nghỉ

```
┌──────────────────────────────────────────────────────┐
│ [11] Xếp ca · Nguyễn Lan · 15/11   (bấm ô lưới)      │
│ Mẫu ca       [Sáng ▾]                                │
│ Đoạn giờ     08:00–12:00  + 13:00–17:00              │
│ [ ] Lặp lại   [Sao chép tuần trước]                  │
│                         [Hủy] [Lưu ca]               │
└──────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────┐
│ [11b] Xếp ca hàng loạt   (nút [Xếp ca], mọi tab)     │
│ Nhân viên  (•) Tất cả nhân viên (6)  ( ) Chọn nhân viên│
│ Ngày  [T2 10][T3 11][T4 12]…[CN 16]  [Cả tuần][Ngày đang xem]│
│ Ca    [x] Sáng  [ ] Chiều  [ ] Nghỉ cả ngày          │
│ Ca hiện có của người và ngày đã chọn sẽ được thay thế.│
│ 6 nhân viên × 7 ngày                                 │
│                         [Hủy] [Lưu ca]               │
└──────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────┐
│ [12] Mẫu ca                         [Tạo mẫu]        │
│ Sáng  08:00–12:00     Chiều 13:00–17:00              │
│ Tối   17:00–20:00     Full  08–12, 13–17            │
│ Đoạn ngoài giờ mở cửa chỉ cảnh báo. Mẫu đang dùng    │
│ chỉ lưu trữ; ca đã xếp không đổi theo mẫu.           │
└──────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────┐
│ [13] Xin nghỉ / Tạo nghỉ cho nhân viên               │
│ Người [Tôi ▾]  Từ [ngày/giờ]  Đến [ngày/giờ]         │
│ [ ] Cả ngày        Lý do (không đưa vào thông báo)    │
│                         [Hủy] [Gửi yêu cầu]          │
└──────────────────────────────────────────────────────┘
```

11. Nút “Xếp ca” hiện ở cả ba tab (Ngày, Tuần, Theo người) cho người có `shift.manage` và mở hộp thoại Xếp ca hàng loạt: radio nhân viên, chip ngày (mặc định tab Ngày = ngày đang xem; Tuần = cả tuần; Theo người = cả tuần và người đang chọn), checkbox mẫu ca, ghi chú thay thế, dòng tóm tắt, chân Hủy/Lưu ca; điện thoại hiện bottom sheet, vùng chạm ≥ 44 px. Bấm ô lưới vẫn mở hộp thoại một người. Sao chép tuần/lặp lại chỉ ở tab Tuần và Theo người. Tạo/sửa ca cần `shift.manage`; người được xếp phải đang hoạt động tại cơ sở. Ca trùng giờ → 409 `SHIFT_OVERLAP`. Lưu thay đổi có thể trả danh sách id lịch bị ảnh hưởng; chỉ cảnh báo, không cập nhật lịch.
12. Mẫu gồm một hay nhiều đoạn trong một ngày, bước 5 phút, không chồng nhau. Tạo/sửa mẫu cần `shift.manage` phủ cơ sở; mẫu có ca sử dụng chỉ được lưu trữ.
13. Nhân viên gửi yêu cầu nghỉ bằng `shift.register` `own`, chỉ cho mình; chọn người khác → 404. Quản lý có `shift.manage` phủ cơ sở được tạo nghỉ cho người khác ở trạng thái `approved`, ghi audit `time_off.created_by_manager`. Lý do không vào audit, outbox hoặc push.

## Nghỉ và đổi ca (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [14] Nghỉ · [Yêu cầu của tôi] [Chờ duyệt (2)]           [Tạo nghỉ cho nhân viên]     │
│ Linh · 15/11 cả ngày · Chờ duyệt       [Xem lịch ảnh hưởng] [Duyệt] [Từ chối]       │
│ Mai  · 16/11 13:00–17:00 · Đã duyệt   [Xem lịch ảnh hưởng]                         │
│ [15] Đổi ca · Nguyễn Lan · 17/11 → 19/11 · Chờ duyệt                [Duyệt] [Từ chối]│
│ [16] Duyệt yêu cầu của chính mình không khả dụng, kể cả khi có shift.manage.        │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

14. Nhân viên tự hủy yêu cầu nghỉ khi còn `pending`. Duyệt/từ chối cần `shift.manage` phủ cơ sở của yêu cầu; khi duyệt có thể xác nhận các lịch bị ảnh hưởng, không tự hủy/đổi chúng. Mỗi thao tác cạnh tranh dùng `version`.
15. Đổi ca là ca của chính người xin sang mẫu/ngày khác; không yêu cầu đồng nghiệp chấp thuận. Người có `shift.manage` phủ cơ sở duyệt. Duyệt thay ca trong một giao dịch; chồng ca → `SHIFT_OVERLAP`, yêu cầu vẫn chờ.
16. Người xin không tự duyệt yêu cầu của mình: 403 `PERMISSION_DENIED`, kể cả khi có `shift.manage`. Ngoài phạm vi cơ sở → 404.

## Nhắc lịch (US-BKG-19)

```
┌──────────────────────────────────────────────────────┐
│ [17] Nhắc lịch · Cấu hình đặt lịch                   │
│ [✓] Nhắc trước 24 giờ    [✓] Nhắc trước 2 giờ        │
│ Mẫu 24h [Xin chào {ten_khach}, lịch {gio_hen}…]      │
│ Mẫu 2h  [Spa nhắc lịch {dich_vu} tại {co_so}…]       │
│ [Xem trước]       [Hủy] [Lưu cấu hình]               │
└──────────────────────────────────────────────────────┘
```

17. Cần `booking.settings` `all`; mặc định bật cả hai mốc. Xem trước dùng biến `{ten_khach}`, `{gio_hen}`, `{dich_vu}`, `{co_so}`. Nhắc chỉ gửi cho lịch `confirmed`, tôn trọng `opt_outs`; lịch dời/hủy/đổi trạng thái thì nhắc cũ không gửi. Gửi qua `send-<channel_account_id>` theo ưu tiên “tin tự động giao dịch”; không phải push. Khung gửi 07:00–21:00 `Asia/Ho_Chi_Minh`; nếu đã qua mốc 24h thì bỏ, nhắc 2h chỉ gửi khi còn ít nhất 30 phút.

## Mobile 390 px (≤ 40 cột)

```
┌──────────────────────────────────────┐
│ Lịch làm việc                        │
│ Ngày · Tuần · Người                  │
│ [<] [T2 10] [T3 11] … [CN 16] [>]    │
│ Số lịch: 3 2 0 4 1 2 0               │
│ Thứ Ba, 11/11            [Xếp ca]    │ (mở Xếp ca hàng loạt, bottom sheet)
│ Nguyễn Lan · Sáng 08–12              │
│  09:00 Peel · [Đã xác nhận]          │
│ Trần Hà · Ngoài ca                   │
│ Lê Mai · Nghỉ phép                   │
│ Cần xử lý · 2                        │
│ [Đổi người] [Dời giờ] [Đề xuất]      │
│ Chat · Khách · Lịch · Thêm           │
└──────────────────────────────────────┘
```

Bộ chọn ngày dạng chip cuộn ngang (`scroll-snap`, chip đã chọn tô đậm) + mũi tên tuần; agenda dọc cho ngày đang chọn, mỗi khối một nhân viên (tên, ca/giờ, ngoài ca/nghỉ, lịch của ngày theo giờ), không có lưới cuộn ngang ở điện thoại. “Xếp ca” mở bottom sheet có “Dời tới…” (US-SHF-08) thay kéo-thả. Trạng thái giữ nguyên: "Chưa có ca trong ngày này.", nhãn "Nghỉ phép", "Ngoài ca", thông báo `SHIFT_OVERLAP`/`PERFORMER_OFF_SHIFT` không đổi. Hộp thoại thành bottom sheet, hành động có nhãn và vùng chạm tối thiểu 44 px. Người có scope `own` chỉ thấy mình; `branch` thấy ca cả cơ sở được cấp. Mục “Cần xử lý” chỉ hiện với người có quyền phù hợp.

## Trạng thái rỗng, tải, lỗi

- Tải: khung xương theo danh sách hoặc lưới đang chọn; nút ghi tạm khóa.
- Rỗng: “Chưa có ca trong ngày này.”; yêu cầu nghỉ/đổi ca: “Không có yêu cầu cần xử lý.”
- Lỗi tải: nêu lỗi chung và nút “Thử lại”, giữ ngày, tab và bộ lọc.
- `SHIFT_OVERLAP`, `TIME_OFF_OVERLAP`, `PERFORMER_OFF_SHIFT` → giữ dữ liệu nhập, chỉ rõ cách xử lý; `VERSION_CONFLICT` tải dữ liệu mới; `INVALID_TRANSITION` tải trạng thái yêu cầu mới.
- Mất quyền giữa chừng: 403 nếu thiếu quyền chức năng, 404 nếu đối tượng ngoài phạm vi; đóng sheet chi tiết.
- Realtime chỉ cập nhật ca/yêu cầu trong phạm vi; thay đổi ca/nghỉ chỉ cảnh báo lịch bị ảnh hưởng.

## Biến thể theo quyền

| Người dùng | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu (`shift.manage` all) | Ca/nghỉ/đổi ca mọi cơ sở trong phạm vi | Xếp ca, quản lý mẫu, nghỉ trực tiếp, duyệt yêu cầu |
| Quản lý (`shift.manage` branch) | Cơ sở được gán | Xếp/duyệt trong cơ sở; không tự duyệt yêu cầu của mình |
| Nhân viên theo template (`shift.view` branch) | Ca của cả cơ sở; trên “Lịch của tôi” chỉ ca của mình | Xin nghỉ/đổi ca của mình nếu có `shift.register` `own`; tự hủy nghỉ còn chờ |
| Role tùy chỉnh có `shift.view` own | Chỉ ca của chính người dùng | Chỉ xem; yêu cầu ghi cần `shift.register` |
| Người chỉ `shift.view` branch/all | Ca trong phạm vi | Chỉ xem; không xếp ca hoặc duyệt |
| Không có `shift.view` | Không có mục Lịch làm việc | API trực tiếp → 403 |

## Truy vết story → khối

| Story | Khối wireframe |
| --- | --- |
| US-SHF-01 | Mẫu ca [12] |
| US-SHF-02 | Theo ngày [1–4], Theo tuần [9–11] |
| US-SHF-03 | Công tắc `use_shifts` [8] |
| US-SHF-04 | Xin nghỉ [13], Nghỉ [14] |
| US-SHF-05 | Duyệt nghỉ [14], lịch ảnh hưởng [7] |
| US-SHF-06 | Đổi ca [15–16] |
| US-SHF-07 | Trạng thái rảnh/nghỉ/ngoài ca [3–8] |
| US-SHF-08 | Lưới, kéo-thả, “Dời tới…”, mobile |
| US-SHF-09 | Nghỉ/đổi ca, cập nhật và cảnh báo [14–16] |
| US-SHF-10 | Báo cáo `/bao-cao`, `dashboard.md` |
| US-SHF-11 | Tổng quan, `dashboard.md` |
| US-SHF-12 | Lịch của tôi, `my-day.md` |
| US-BKG-19 | Nhắc lịch [17] |
| US-BKG-20 | Lịch của tôi, `my-day.md` |
| US-BKG-21 | “Cần xử lý” [7], `dashboard.md` |

Q-35 (liệu trình) và Q-27 (một Zalo nhiều cơ sở) còn mở; wireframe không giả định phương án cho hai câu hỏi này.
