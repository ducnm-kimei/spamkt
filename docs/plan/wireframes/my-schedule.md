# Wireframe: Lịch của tôi — dải tuần + agenda

Brief: §4, §8, §9 · Story: US-SHF-12, US-BKG-20 · Vai trò: KTV/Bác sỹ và nhân viên xem lịch của chính mình · Cập nhật: 2026-12-16

Trạng thái: đề xuất bố cục, chờ chủ dự án duyệt

**Mục đích:** bố cục dải tuần + agenda của S21-04 thay cho danh sách từng ngày; mở rộng từ `my-day.md`. Tiêu chí ở `docs/plan/s21-spec.md` §4. Route và push giữ như `my-day.md`.

## PC (≤ 100 cột)

```
[1] Lịch của tôi · Tuần 14–20/12/2026                          [Hôm nay]
────────────────────────────────────────────────────────────────────────
[2] ‹ Tuần trước                                                 Tuần sau ›
[3] ╔════════╗ ┌────────┐ ┌────────┐ ┌────────┐ ┌────────┐ ┌────────┐ ┌────────┐
    ║[4] T2  ║ │   T3   │ │   T4   │ │   T5   │ │   T6   │ │   T7   │ │   CN   │
    ║    14  ║ │   15   │ │   16   │ │   17   │ │   18   │ │   19   │ │   20   │
    ║  •  •  ║ │   •    │ │        │ │   •    │ │   • •  │ │        │ │        │
    ╚════════╝ └────────┘ └────────┘ └────────┘ └────────┘ └────────┘ └────────┘
────────────────────────────────────────────────────────────────────────
[5] Chi tiết T2, 14/12
┌───────────────────────────────────────────────────────────────────────┐
│ Ca sáng 08:00–12:00                              [7] Yêu cầu nghỉ     │
│ [6] 09:00–10:00 · Peel da · P2 · Chị Ngọc (SĐT che)  [Đã nhận]       │
│ [6] 10:30–11:15 · Chăm sóc da · P1 · Khách (SĐT che) [Đang làm]      │
└───────────────────────────────────────────────────────────────────────┘
[8] Ca chiều 13:00–17:00 · chưa có lịch hẹn
[9] 16–29/12: không có ca
```

1. Đầu trang: "Lịch của tôi", khoảng tuần, nút "Hôm nay" đưa ngày chọn về hôm nay theo `Asia/Ho_Chi_Minh`.
2. Nút tuần trước/sau trong cửa sổ 14 ngày; nút vô hiệu ở biên (đầu/cuối cửa sổ), không có tuần để cuộn thì `disabled`.
3. Dải 7 ngày T2–CN: chấm (•) khi ngày có ca hoặc lịch hẹn; mỗi nút ngày có `aria-label` đủ (ví dụ "Thứ Ba 15/12, có 1 ca, 1 lịch hẹn"); chấm là trang trí `aria-hidden`.
4. Ngày chọn nổi (viền `brand`, `aria-current="date"`); mặc định là hôm nay; bấm để đổi vùng chi tiết [5].
5. Vùng chi tiết ngày chọn: chỉ dữ liệu của chính người dùng hiện tại.
6. Dòng lịch hẹn: giờ, dịch vụ, phòng, khách (SĐT che nếu thiếu quyền xem đầy đủ), nút trạng thái theo quyền như `my-day.md`.
7. Nút "Yêu cầu nghỉ" nằm cạnh ca trong vùng chi tiết (không tách khối riêng bên dưới).
8. Ca ngày chọn theo `shifts.md`; ngày không có ca đã xếp và không nghỉ hiện "Chưa xếp ca".
9. Chuỗi ≥ 3 ngày liền không ca/nghỉ/lịch hẹn gộp một dòng "16–29/12: không có ca", không render từng ngày.

## Mobile 390 px (một cột, ≤ 40 cột)

```
+--------------------------------------+
| [1] Lịch của tôi         [Hôm nay]   |
| [2] ‹ Trước  Tuần 14–20/12  Sau ›    |
| [3] T2 T3 T4 T5 T6 T7 CN             |
|     14 15 16 17 18 19 20             |
|     •  •  •     •  •                 |
| [4] ▔▔ T2, 14/12 (đang chọn) ▔▔     |
| [5] Ca sáng 08:00–12:00              |
| [7] Yêu cầu nghỉ                     |
| [6] 09:00–10:00 Peel da · P2         |
|     Chị Ngọc · 09xx xxx 123          |
|     [Đã nhận]                        |
| [8] Ca chiều 13:00–17:00             |
| [9] 16–29/12: không có ca            |
+--------------------------------------+
```

Mobile một cột: dải 7 ô ngày nhỏ cuộn ngang (hoặc co vừa màn hình) nằm trên, vùng chi tiết ngày bên dưới; "Yêu cầu nghỉ" vẫn cạnh ca.

## Biến thể

- **Toàn bộ 14 ngày trống:** dải 7 ngày vẫn hiện; vùng chi tiết một dòng tóm tắt "14 ngày tới chưa có ca hay lịch hẹn.", không lặp 14 dòng.
- **Ca nhiều ngày:** nhiều ô ngày có chấm; dòng [9] chỉ gộp chuỗi ≥ 3 ngày liền không ca/nghỉ/lịch hẹn.
- **Hôm nay có lịch hẹn:** mặc định chọn hôm nay; agenda hiện lịch hẹn kèm nút trạng thái và "Yêu cầu nghỉ" cạnh ca.
- **Ngày nghỉ đã duyệt:** thay danh sách ca bằng "Bạn nghỉ ngày này"; nút "Yêu cầu nghỉ" theo quyền hiện hành.
- **Mobile vs PC:** PC dải đủ 7 ngày trong một hàng; mobile một cột, chi tiết bên dưới.
- **Quyền hạn chế:** chỉ dữ liệu lịch/ca của chính người dùng; không hiện lịch người khác, không dữ liệu da/sức khỏe.

## Trạng thái

- **Đang tải:** skeleton dải 7 ô + vùng chi tiết, không hiện dữ liệu tạm của người khác.
- **Lỗi:** "Không tải được lịch của bạn." + nút "Thử lại".
- **Rỗng:** như biến thể 14 ngày trống / ngày nghỉ / chưa xếp ca.

## Truy vết story → khối

| Story | Khối wireframe |
| --- | --- |
| US-SHF-12 | Dải tuần [1–4], chi tiết ngày [5–8], dòng gộp [9], mobile, rỗng/tải/lỗi |
| US-BKG-20 | Nút "Đã nhận" trong dòng lịch hẹn [6] |
