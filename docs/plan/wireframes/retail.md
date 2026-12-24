# Bán lẻ tại quầy (menu "Bán lẻ")

Mục đích: bán nhanh sản phẩm `retail` và dịch vụ lẻ (gói mẫu thêm ở S25-07) cho một khách **có hồ sơ** trong CRM, tạo đơn và thu tiền trên một màn, không phải mở từng hồ sơ; đồng thời xem đơn gần đây của cơ sở để tìm lại đơn không mở từ khách. Giao diện nằm trong khung [app-shell.md](app-shell.md) (menu "Bán lẻ", `/ban-le`; mobile mục "Bán lẻ" trong "Thêm").

Vai trò dùng chính: nhân viên có `customer.order` (Chủ sở hữu, Quản lý, Sale theo phạm vi cơ sở). Nút thu tiền cần thêm `customer.payment`; xem tồn kho cần `inventory.view`; mở phiếu chuyển kho cần `inventory.manage`. Không hiển thị gì ngoài quyền (API vẫn kiểm, bất biến 2). SĐT khách che `09xx xxx 123` nếu thiếu quyền xem đầy đủ.

Nguồn: `docs/plan/tasks/S25.md` mục S25-05; `docs/plan/open-questions.md` Q-90 (chốt (a): bắt buộc hồ sơ khách, có "Thêm khách nhanh"), Q-91 (kho mặc định của cơ sở bán, đổi được trong màn; FEFO ở server; thiếu hàng từ chối cả đơn, gợi ý kho khác còn hàng, chuyển kho bằng phiếu chuyển sẵn có của S8, không làm cơ chế mới), Q-92 (`customer.order`), `docs/plan/decisions/2026-12-19-retail-sales.md`.

## PC (≥ 761 px): hai cột, giỏ dính bên phải

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ BÁN LẺ · Cơ sở Hoa Mai / Q.3 ▾                                     [11] Bán lẻ | Đơn gần đây │
├───────────────────────────────────────────────────────┬──────────────────────────────────────┤
│ [1] Khách: [Nguyễn Lan · 09xx xxx 123] [Đổi khách]    │ [4] GIỎ HÀNG (2 dòng)                │
│     [+ Thêm khách nhanh]                              │ ┌──────────────────────────────────┐ │
│ [2] [Sản phẩm] Dịch vụ                                │ │ [5] Kem dưỡng · SP01 · 150.000 đ │ │
│ [3] ⌕ Tìm theo tên hoặc mã…                           │ │   [-] [2] [+]  Giá [150000] đ    │ │
│ ┌─────────────────────┐ ┌─────────────────────┐       │ │   Dòng: 300.000 đ         [Xóa]  │ │
│ │ Kem dưỡng           │ │ Serum B5            │       │ ├──────────────────────────────────┤ │
│ │ SP01 · 150.000 đ    │ │ SP02 · Nhập giá     │       │ │ [5] Massage 90' · Dịch vụ        │ │
│ │ Còn 12              │ │ Còn 3               │       │ │   Giá [100000] đ                 │ │
│ └─────────────────────┘ └─────────────────────┘       │ │   Dòng: 100.000 đ         [Xóa]  │ │
│ ┌─────────────────────┐   [Hiện cả hàng hết]          │ ├──────────────────────────────────┤ │
│ │ Xà phòng (hết)      │                               │ │ [7] Tổng cộng         400.000 đ  │ │
│ └─────────────────────┘                               │ │ [8] (•) Tiền mặt ( ) Chuyển khoản│ │
│ [9] Kho bán: [Kho Q.3 (mặc định) ▾]                   │ │     ( ) Thẻ                      │ │
│                                                       │ │ [10] [Tạo đơn]                   │ │
│                                                       │ │ [Tạo đơn + thu tiền]             │ │
└───────────────────────────────────────────────────────┴──────────────────────────────────────┘
```

1. Khối khách: chip tên + SĐT che (đầy đủ khi có quyền xem SĐT); "Đổi khách" mở tìm khách theo tên/SĐT (chỉ mục có sẵn), "Thêm khách nhanh" tạo hồ sơ thật chỉ với tên + SĐT (Q-90). Chưa chọn khách: nhãn "Chọn khách để bán", nút tạo đơn bị khóa, `aria-live` báo cần chọn khách.
2. Tab `Sản phẩm | Dịch vụ` (S25-07 thêm tab gói mẫu). Chỉ sản phẩm đang dùng loại `retail`; không hiện sản phẩm đã lưu trữ. Không có `inventory.view`: chỉ còn tab `Dịch vụ` kèm thông báo "Bạn chưa có quyền xem tồn kho, chỉ bán được dịch vụ". Gói tenant tắt module kho (`inventory`): ẩn sản phẩm + thông báo tương tự.
3. Ô tìm theo tên/mã, lọc lưới ngay khi gõ (listbox, `aria-activedescendant`, chú thích 18). Ô kết quả: tên, mã, giá bán hoặc "Nhập giá" khi sản phẩm chưa có `salePriceVnd`, "Còn N" = tổng tồn khả dụng của kho đang chọn (cộng lô chưa hết hạn, làm tròn xuống). Tile hết hàng bị vô hiệu và ẩn sau nút "Hiện cả hàng hết". Không có kho mặc định: lưới sản phẩm khóa, thông báo "Cơ sở chưa có kho mặc định" + liên kết cấu hình kho theo quyền.
4. Giỏ dính bên phải trên PC: mỗi dòng có tên, mã (sản phẩm), số lượng `[-] 2 [+]` (sản phẩm; bấm hoặc gõ số, kẹp 1…999; dòng dịch vụ cố định số lượng 1), ô giá sửa được (đồng nguyên, nhóm `.` hoặc khoảng trắng; "150.000" hợp lệ, "1,5" không), thành tiền dòng, nút "Xóa". Giá gợi ý tự điền khi thêm dòng và cập nhật lại theo sản phẩm/dịch vụ **chỉ khi** người dùng chưa sửa giá; sửa tay thì giữ giá đã nhập. Dòng mới thứ 21 bị bỏ qua (tối đa 20 dòng).
5. Dòng bị khóa tồn: xem biến thể "Dòng khóa" bên dưới. Tồn hiển thị là gợi ý phía client; server vẫn quyết định, lỗi 422 `ORDER_INSUFFICIENT_STOCK` được ánh xạ lại dòng tương ứng.
6. (Không vẽ riêng; dòng giỏ có đủ xóa/sửa số lượng/giá.)
7. Tổng cộng = tổng thành tiền các dòng hợp lệ; hiện "—" và khóa nút tạo đơn khi có dòng lỗi giá/giá × số lượng vượt mức, giỏ rỗng hoặc còn dòng khóa tồn. Giỏ rỗng: thông báo "Giỏ đang trống, chọn sản phẩm hoặc dịch vụ".
8. Hàng phương thức thu: `Tiền mặt | Chuyển khoản | Thẻ`, mặc định Tiền mặt; **ẩn hoàn toàn** cùng nút "Tạo đơn + thu tiền" khi thiếu `customer.payment` (khi đó chỉ còn "Tạo đơn").
9. Chọn kho bán: mặc định là kho mặc định của cơ sở đang chọn (Q-91, đổi được ở đây); đổi kho tính lại "Còn N" và dòng khóa. Không tự chuyển kho.
10. Hành động: "Tạo đơn" chỉ tạo đơn; "Tạo đơn + thu tiền" tạo đơn rồi ghi khoản thu theo phương thức đã chọn (hai thao tác tuần tự, một lần bấm chỉ gửi một lần, khóa nút khi đang gửi). Đơn tạo xong nhưng thu lỗi → biên nhận "đã tạo, chưa thu" kèm nút "Thu tiền" (chú thích 14). Kết quả không rõ (mất mạng/5xx) → không tự tạo lại, thông báo "Chưa rõ kết quả" và trỏ tới tab "Đơn gần đây".
11. Tab "Đơn gần đây" của cơ sở: xem mục riêng bên dưới.

## Mobile (≤ 760 px, ≤ 40 ký tự): một tay

```
+--------------------------------------+
| Bán lẻ · Q.3 ▾         [11] Đơn     |
| [1] Nguyễn Lan · 09xx xxx 123 [Đổi]  |
| [+ Thêm khách nhanh]                 |
| [2] Sản phẩm | Dịch vụ               |
| [3] ⌕ Tìm theo tên hoặc mã…          |
| +----------------------------------+ |
| | [5] Kem dưỡng SP01               | |
| | 150.000 đ · Còn 12         [+]   | |
| | Serum B5 · SP02                  | |
| | Nhập giá · Còn 3           [+]   | |
| +----------------------------------+ |
| ...danh sách cuộn...                 |
|                                      |
+--------------------------------------+
| [13] 2 món · 400.000 đ    [Xem giỏ]  |
+--------------------------------------+
```

12. Mỗi hàng là một thẻ sản phẩm/dịch vụ một tay: vùng bấm ≥ 44 px, nút "+" vuông 44 px bên phải (chạm lần nữa tăng số lượng; dòng mới thêm phát `aria-live="polite"` "Đã thêm Kem dưỡng, giỏ 2 món"). Sản phẩm hết hàng không hiện (hoặc sau "Hiện cả hàng hết"). Không có quyền/tắt kho: còn dịch vụ + thông báo như chú thích 2.
13. Thanh dưới dính đáy, chừa `env(safe-area-inset-bottom)`: `N món · tổng · [Xem giỏ]`; bấm "Xem giỏ" mở bottom sheet giỏ hàng (theo kiểu sheet của `app-shell.md`: kéo xuống/✕, bẫy focus, trả focus về nút mở, nút hành động dính đáy):

```
+--------------------------------------+
| Kéo xuống · X                        |
| GIỎ HÀNG (2 món)                     |
| Kem dưỡng SP01                       |
| [-] 2 [+]   [150000]    300.000 đ    |
| [Xóa]                                |
| Massage 90'                          |
| [100000]                100.000 đ    |
| [Xóa]                                |
| Tổng cộng              400.000 đ     |
| (•) Tiền mặt ( ) Chuyển khoản       |
| ( ) Thẻ                              |
| [Tạo đơn] [Tạo đơn + thu tiền]       |
+--------------------------------------+
```

## Biên nhận (sau khi tạo đơn)

```
┌─ Đơn #a1b2 ──────────────────────────────────────┐
│ Khách: Nguyễn Lan · 09xx xxx 123                 │
│ Kem dưỡng SP01      2 × 150.000 đ      300.000 đ │
│ Massage 90'                            100.000 đ │
├──────────────────────────────────────────────────┤
│ Tổng cộng                              400.000 đ │
│ [14] Đã thu 400.000 đ · Tiền mặt                 │
│ (hoặc) Chưa thu 400.000 đ         [Thu tiền]     │
│ [15] [Bán tiếp]              [Xem đơn gần đây]   │
└──────────────────────────────────────────────────┘
```

14. Trạng thái thu: "Đã thu" kèm phương thức khi ghi khoản thu thành công; "Chưa thu" kèm nút "Thu tiền" khi đơn đã tạo nhưng bước thu thất bại (không tạo lại đơn, không gửi lặp); bấm "Thu tiền" gọi đúng đường ghi khoản thu, thành công thì chuyển sang "Đã thu". Nếu kết quả tạo đơn không rõ, không hiện biên nhận thành công mà hiện thông báo kèm nút tới "Đơn gần đây" để kiểm tra trước khi thao tác lại.
15. "Bán tiếp" xóa giỏ, giữ cơ sở và kho đã chọn, đưa focus về ô tìm sản phẩm (không giữ khách cũ); "Xem đơn gần đây" mở tab đơn gần đây của cơ sở.

S30 "Dùng buổi đầu ngay": giỏ là gói thì có ô này (mặc định tắt), chỉ hiện khi đủ quyền walk-in ở cơ sở bán. Bán xong, hiện biên nhận và mở hộp thoại "Khách đến, dùng dịch vụ" chọn sẵn cơ sở và dòng gói vừa bán. Đóng hay lỗi ở hộp thoại thì đơn giữ nguyên, có nút mở lại. Dịch vụ lẻ chưa có ô.
Kết quả ghi buổi chưa rõ (mạng/5xx) mà đóng hộp thoại: cảnh báo "Chưa rõ buổi dùng đã ghi chưa. Kiểm tra Lịch hôm nay trước khi ghi lại.", không còn nút mở lại.

## Dòng khóa tồn và kho khác

```
[5] Serum B5 · SP02
    Giá [180000] đ                  Dòng: 540.000 đ  [Xóa]
    ⚠ Chỉ còn 3                    (icon + chữ; không tăng quá 3)
    Kho B: còn 12       [Chuyển kho]  → /kho/phieu (cần inventory.manage)
    (thiếu quyền)       nhờ quản lý chuyển kho (chữ thường, không phải liên kết)
```

16. Khi `quantity > sellable` của kho đang chọn: dòng bị khóa (nền cảnh báo, viền cảnh báo, icon ⚠ + chữ "Chỉ còn N", `aria-disabled` trên nút tăng), nút tạo đơn bị khóa kèm thông báo tổng. Liệt kê kho khác còn tồn khả dụng (`Kho B: còn 12`, cộng lô chưa hết hạn, làm tròn xuống, sắp theo tên kho rồi id), bỏ kho đang chọn, kho hết hàng, lô hết hạn. Có `inventory.manage`: "Chuyển kho" là liên kết tới `/kho/phieu` (phiếu chuyển có sẵn của S8; không tạo cơ chế mới, không tự chuyển). Không có quyền: chỉ chữ "nhờ quản lý chuyển kho". Thiếu tồn do server trả 422 `ORDER_INSUFFICIENT_STOCK`: ánh xạ theo `productId`, hiện "Chỉ còn {available}" và danh sách kho khác server trả kèm.

## Trạng thái

- **Chưa chọn khách** (mặc định lúc mở): khối khách hiện "Chọn khách để bán"; giỏ vẫn thêm được nhưng nút `Tạo đơn` / `Tạo đơn + thu tiền` bị khóa, thông báo "Cần chọn khách có hồ sơ trước khi tạo đơn" (Q-90, không bán khách vãng lai).
- **Giỏ rỗng**: vùng giỏ hiện "Giỏ đang trống" + hướng dẫn chọn hàng; tổng 0 đ; nút tạo đơn bị khóa.
- **Không có `inventory.view`**: chỉ tab `Dịch vụ` + thông báo "Chưa có quyền xem tồn kho nên chỉ bán được dịch vụ"; giỏ dịch vụ vẫn tạo đơn bình thường.
- **Tenant tắt module kho**: như trên, thông báo "Gói hiện tại chưa có Kho, chỉ bán được dịch vụ".
- **Chưa có kho mặc định của cơ sở**: tab `Sản phẩm` khóa/ẩn, thông báo "Cơ sở chưa có kho mặc định" + liên kết tới Kho nếu có quyền; dịch vụ vẫn bán được.
- **Đang tải** khách/lưới/đơn gần đây: khung xương từng vùng (chip khách, lưới tile, dòng giỏ), không nháy "hết hàng" khi chưa có số liệu; nút tạo đơn chờ dữ liệu.
- **Lỗi tải** danh mục/tồn: thông báo lỗi trong vùng + nút "Thử lại" (tải lại đúng truy vấn, giữ khách/giỏ đã nhập); lỗi tải đơn gần đây hiện trong tab kèm "Thử lại".
- **Tạo đơn thành công, thu tiền lỗi**: biên nhận ở trạng thái "đã tạo, chưa thu" + nút "Thu tiền" (chú thích 14), không hiện lại nút tạo đơn.
- **Kết quả không rõ** (mất mạng, 5xx, timeout sau khi bấm tạo đơn/thu): banner "Chưa rõ kết quả, đơn có thể đã được tạo. Kiểm tra Đơn gần đây trước khi thử lại." + liên kết mở tab Đơn gần đây; không tự động gửi lại; giữ nguyên giỏ để đối chiếu.
- **Không có kết nối mạng**: banner mất mạng, nút hành động bị khóa; không cần phiên Zalo để bán (phiên Zalo rớt không ảnh hưởng màn Bán lẻ).

## Tab "Đơn gần đây" (f)

```
┌─ [Bán lẻ] [• Đơn gần đây] ────────────────────────────────────────────────────────┐
│ [17] Từ ngày [18/12/2026]  Đến ngày [19/12/2026]  Nhân viên [Tất cả ▾]           │
├───────────────────────────────────────────────────────────────────────────────────┤
│ #a1b2 · Nguyễn Lan · 10:45 · 400.000 đ                                           │
│ #9c3d · Trần Minh · 09:12 · 120.000 đ                                   [Đã hủy] │
│ [Xem thêm]                                                                        │
└───────────────────────────────────────────────────────────────────────────────────┘
```

17. Lọc theo `Từ ngày`, `Đến ngày` (mặc định hôm nay, theo giờ Việt Nam), `Nhân viên` (danh sách trong phạm vi xem); đổi bộ lọc thì tải lại từ trang đầu. Mỗi dòng: `#xxxx · khách · giờ · tổng · Đã hủy` (huy hiệu "Đã hủy" chỉ khi đơn đã hủy; giờ hiển thị theo `Asia/Ho_Chi_Minh`); bấm mở hồ sơ/đơn nếu có quyền xem khách, ngoài phạm vi thì API trả 404. Phân trang cursor "Xem thêm" giữ bộ lọc; hết trang thì ẩn nút. Trạng thái rỗng: "Chưa có đơn trong khoảng này". Đang tải: khung xương dòng; lỗi: thông báo + "Thử lại".

## Bàn phím và trợ năng (g)

| Phím / hành vi | Kết quả |
| --- | --- |
| Mở màn | Focus tự động vào ô tìm sản phẩm (sau khi khách đã chọn; lần đầu focus ô tìm khách) |
| `ArrowDown` / `ArrowUp` | Di chuyển highlight trong listbox kết quả (ô tìm giữ `aria-activedescendant` trỏ id dòng đang chọn, không rời focus khỏi ô tìm) |
| `Enter` | Thêm dòng đang highlight; nếu chưa highlight thì thêm kết quả khả dụng đầu tiên; focus quay lại ô tìm để thêm tiếp |
| `Esc` | Xóa nội dung ô tìm (và highlight), giữ focus trong ô |
| Số lượng | Nút `+`/`-` (phím hoặc bấm), hoặc gõ số trực tiếp vào ô số lượng; kẹp 1…999; `−`/`+` bàn phím tăng giảm khi ô số lượng đang focus |
| `Tab` | Thứ tự: khách → tìm kiếm → lưới kết quả → giỏ (số lượng, giá, xóa) → phương thức thu → hành động |
| Thông báo | `aria-live="polite"` cho "Đã thêm …", số món/tổng đổi, lỗi giá, cảnh báo tồn, kết quả tạo đơn/thu tiền; `role="alert"` cho lỗi chặn tạo đơn |

18. Danh sách kết quả dùng `role="listbox"`, mỗi kết quả `role="option"` + `aria-selected`; ô tìm có `aria-controls`, `aria-activedescendant`. Tên nút có ngữ cảnh ("Tăng Kem dưỡng", "Xóa Massage 90'"), không chỉ icon. Mọi vùng bấm ≥ 44 px trên mobile; tương phản đạt WCAG AA; lỗi giá và lỗi tồn nêu bằng chữ cạnh ô, không chỉ màu. Không log SĐT đầy đủ hay dữ liệu nhạy cảm.
