# Wireframe: Màu thương hiệu

Brief: §5 · Story: US-TEN-08 · Vai trò: Chủ sở hữu/Quản lý có `tenant.settings` đổi màu; nhân viên khác chỉ xem · Cập nhật: 2026-12-16

Trạng thái: đề xuất bố cục, chờ chủ dự án duyệt

**Mục đích:** khối "Cài đặt → Màu thương hiệu" theo mặc định Q-87 (a) — một giá trị `brandColor` chung, **theo mặc định Q-87 chưa xác nhận** (Q-87 còn Mở). Tiêu chí ở `docs/plan/s21-spec.md` §5.

## PC (≤ 100 cột)

```
[1] Cài đặt › Thương hiệu › Màu thương hiệu
────────────────────────────────────────────────────────────────────────
[2] Bảng màu (8 tên cũ + Tùy chỉnh)
 ┌──────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
 │ ■ teal       │ │ ■ emerald    │ │ ■ blue       │ │ ■ violet     │
 │ #087970      │ │ #0c7d48      │ │ #1f68bc      │ │ #7152b5      │
 └──────────────┘ └──────────────┘ └──────────────┘ └──────────────┘
 ┌──────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
 │ ✓ ■ pink     │ │ ■ red        │ │ ■ amber      │ │ ■ slate      │
 │ #a53c75      │ │ #af3c3a      │ │ #915c08      │ │ #626975      │
 └──────────────┘ └──────────────┘ └──────────────┘ └──────────────┘
 ┌──────────────┐
 │ ■ Tùy chỉnh  │  [3] Hex: [#RRGGBB      ]
 └──────────────┘
Lỗi: "Mã màu phải dạng #RRGGBB"   (hiện dưới ô nhập, khóa nút Lưu)
────────────────────────────────────────────────────────────────────────
[4] Xem trước
 ┌──────────────────────────────┐ ┌──────────────────────────────┐
 │ Nền sáng                     │ │ Nền tối                      │
 │ [Nút chính]  [Thẻ ưu đãi]    │ │ [Nút chính]  [Thẻ ưu đãi]    │
 └──────────────────────────────┘ └──────────────────────────────┘
[5] ⓘ Màu đã được làm tối để chữ trắng đọc rõ (tương phản ≥ 4.5:1):
      #xxxxxx → #yyyyyy
────────────────────────────────────────────────────────────────────────
[6]                                    [Hoàn tác]      [Lưu màu]
```

1. Trang "Cài đặt → Màu thương hiệu"; dùng chung một component với `apps/web/components/settings/portal/brand-form.tsx` (khối cổng khách); mặc định một giá trị chung cho cả app nhân viên và cổng khách (Q-87 (a), chưa xác nhận).
2. Lưới 8 ô từ 8 tên cũ (`teal`, `emerald`, `blue`, `violet`, `pink`, `red`, `amber`, `slate`) map sang hex; thêm ô "Tùy chỉnh" để nhập hex; ô đang chọn có dấu ✓.
3. Ô nhập hex `#RRGGBB` (nhận chữ hoa/thường, chuẩn hóa chữ thường khi lưu); sai định dạng hiện lỗi "Mã màu phải dạng #RRGGBB" dưới ô và khóa nút Lưu.
4. Xem trước nút và thẻ trên nền sáng và nền tối; lưu xong áp ngay vào sidebar/nút (token `brand`), không cần tải lại.
5. Thông báo khi server trả cờ `darkened`: "Màu đã được làm tối để chữ trắng đọc rõ (tương phản ≥ 4.5:1): #xxxxxx → #yyyyyy"; ẩn khi không làm tối. Không log URL/khóa.
6. "Lưu màu" gọi API cấu hình tenant (`tenant.settings`), audit ghi mỗi lần đổi cấu hình; "Hoàn tác" trả về giá trị đã lưu gần nhất.

## Mobile 390 px (một cột, ≤ 40 cột)

```
+--------------------------------------+
| [1] Màu thương hiệu                  |
| [2] [teal][emerald][blue][violet]    |
|     [pink✓][red][amber][slate]       |
| [3] Tùy chỉnh: [#RRGGBB    ]         |
| [4] Xem trước nền sáng / tối         |
|     [Nút] [Thẻ]  |  [Nút] [Thẻ]      |
| [5] ⓘ Làm tối: #xxxxxx → #yyyyyy     |
| [6]            [Hoàn tác]  [Lưu]     |
+--------------------------------------+
```

## Biến thể

- **Người không có quyền cài đặt** (thiếu `tenant.settings`): chỉ xem, nút Lưu ẩn/khóa; gọi API bị 403.
- **Dữ liệu cũ dạng tên:** 8 tên cũ đọc thành hex tương ứng, ô tương ứng được chọn; lưu lại ghi hex.
- **Nếu Q-87 chọn (b):** hai khối (nhân viên / cổng khách) dùng cùng component, hai giá trị riêng.
- **Mobile vs PC:** PC lưới 4 cột + xem trước cạnh nhau; mobile một cột cuộn dọc.

## Trạng thái

- **Đang tải:** skeleton lưới màu + ô hex + ô xem trước.
- **Lỗi tải:** "Không tải được màu thương hiệu." + nút "Thử lại".
- **Rỗng (chưa đặt):** hiện màu mặc định hiện tại kèm chú thích "Đang dùng màu mặc định".
