# Wireframe: Khối thương hiệu sidebar (logo, tên spa, chọn cơ sở)

Brief: §3, §5 · Story: US-TEN-08, US-TEN-10 · Vai trò: mọi nhân viên đã đăng nhập; đổi cơ sở chỉ là bộ lọc trong phạm vi được phép · Cập nhật: 2026-12-16

Trạng thái: đề xuất bố cục, chờ chủ dự án duyệt

**Mục đích:** bố cục khối đầu sidebar (`apps/web/components/app/sidebar.tsx`, `branch-selector.tsx`) gồm logo, tên spa và nút chọn cơ sở; khung chung theo `app-shell.md`. Tiêu chí S21-03 ở `docs/plan/s21-spec.md` §3.

## PC — sidebar 236 px (≈ 30 cột)

```
┌────────────────────────────┐
│ [1] ┌──┐  [2] Spa Hoa Mai… │
│     └──┘  (tooltip đầy đủ) │
│                            │
│ [3] ┌────────────────────┐ │
│     │ Chi nhánh Q.3     ▾│ │
│     └────────────────────┘ │
│                            │
│ [4] ┌────────────────────┐ │
│     │ ⌕ Tìm cơ sở…      │ │
│     │ ✓ Chi nhánh Q.3    │ │
│     │   Chi nhánh Thảo…  │ │
│     │   Tất cả cơ sở     │ │
│     └────────────────────┘ │
│                            │
│ [5] Thu gọn: ┌──┐ Q.3      │
└────────────────────────────┘
```

## PC — sidebar 212 px (761–1350 px, ≈ 27 cột)

```
┌─────────────────────────┐
│ [1]◎ [2] Spa Hoa M…     │
│ [3] Chi nhánh Q.3    ▾  │
│ [4] (menu như trên)     │
│ [5] ◎ Q.3               │
└─────────────────────────┘
```

1. Ô logo 40 px (`size-10`): ảnh logo nếu có, thiếu logo thì chữ cái đầu trên nền soft brand; bấm về `/`.
2. Tên spa (tenant): một dòng, cắt `…` (`truncate`) kèm `title` chứa tên đầy đủ; cách khối chọn cơ sở ≥ 8 px (không nhãn "Cơ sở" dính ô chọn).
3. Nút cơ sở đang chọn: chữ + mũi tên `▾`, chỉ dùng token `brand` (không màu viết cứng), mục chạm ≥ 44 px, nhãn cho screen reader qua `aria-label` (ví dụ "Cơ sở đang chọn: Chi nhánh Q.3"); bấm mở menu [4].
4. Menu đổi cơ sở: danh sách cơ sở `active` được phép, dấu ✓ ở cơ sở hiện tại; ô tìm chỉ hiện khi ≥ 8 cơ sở; mục "Tất cả cơ sở" chỉ khi ≥ 2 cơ sở; chọn xong đóng menu, lưu lựa chọn trên thiết bị, không mở rộng/thu hẹp quyền ở server.
5. Trạng thái thu gọn: chỉ logo + tên cơ sở viết tắt (`Q.3`), cùng nút [3] để mở lại.

## Biến thể

- **Một cơ sở:** chỉ logo [1] + tên spa [2] + tên cơ sở dạng chữ (không mũi tên, không menu [4], không `aria-label` nút chọn).
- **Nhiều cơ sở:** như trên; < 8 cơ sở ẩn ô tìm, ≥ 8 cơ sở hiện ô tìm.
- **Tên dài:** tên spa `truncate` + `title`; tên cơ sở trong menu cắt `…` kèm tooltip.
- **Thiếu logo:** ô [1] hiện chữ cái đầu (40 px), không vỡ chiều cao sidebar.
- **Chỉ thấy cơ sở được phép:** menu chỉ liệt kê cơ sở `active` có role của tôi (hoặc mọi cơ sở nếu role toàn tenant); đổi cơ sở không đổi quyền/phạm vi.
- **Mobile (≤ 760 px):** khối nằm trong menu "Thêm" (`mobile-nav.tsx`), dòng "Cơ sở: Chi nhánh Q.3" mở bottom sheet cùng menu [4]:

```
+--------------------------------------+
| Thêm                                 |
| ...                                  |
| [1][2] Logo + Spa Hoa Mai            |
| [3] Cơ sở: Chi nhánh Q.3          ▾  |
| [4] (bottom sheet: tìm + danh sách)  |
| ...                                  |
+--------------------------------------+
```

## Trạng thái

- **Đang tải:** khung xám cho [1]–[3], không nháy tên cơ sở sai quyền.
- **Lỗi tải cơ sở:** nút [3] thay bằng "Không tải được cơ sở" + "Thử lại"; logo và tên spa vẫn hiện theo `/api/me`.
- **Rỗng:** chưa chọn được cơ sở nào (lỗi quyền) → chỉ còn logo + tên spa, không mở được menu [4].

## Kiểm nhất quán

- Chỉ dữ liệu người dùng hiện tại được phép thấy; đổi cơ sở không đổi quyền server (`permissions.md` §4.2).
- Dùng token `brand`; không thêm câu hỏi mở mới.
