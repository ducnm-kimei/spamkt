# Wireframe: app khách hàng — màn phía nhân viên

Brief: §5, §7, §8 · Story: US-KH-01, -02, -06, -09, -10, -11, -14, -17 · Vai trò: Chủ sở hữu, Quản lý, Sale, KTV/Bác sỹ (theo quyền) · Quyết định: `decisions/2026-12-05-customer-app.md` D4, D5, D6, D7, D10 · Cập nhật: 2026-12-05

**Chuẩn hình ảnh:** demo nhân viên `docs/design/demo/` (`Management.tsx` `Settings` cho Cài đặt; `Customers.tsx` `CustomerDetail` cho hồ sơ khách; `Chat.tsx` cho hộp chat). Khung app: `app-shell.md`. Màn phía nhân viên **không** dùng mẫu app khách (trừ khối "Xem trước" ở §1). Mọi nút ẩn khi thiếu quyền nhưng server vẫn kiểm; lỗi 403/404/409 hiện tiếng Việt.

## 1. Cài đặt › App khách hàng (tab mới trong Cài đặt)

```
┌─ Cài đặt ──────────────────────────────────────────────────────────────────────────┐
│ Chung | Kết nối Zalo | Đặt lịch | Kho | [App khách hàng] | Thông báo                 │
├────────────────────────────────────────────────────────────────────────────────────┤
│ [1] App khách hàng                            [ ◯━ Đang tắt ]   ▸ Mở app (/khach/) │
│     Link cho khách: https://lavender.spa-co.shop/khach/   [Sao chép] [QR]           │
│ ┌ Thương hiệu ─────────────────────────────┐ ┌ [2] Xem trước (390 px) ──────────┐ │
│ │ Tên hiển thị   [Lavender Spa & Clinic  ] │ │ ┌───────────────────────────┐    │ │
│ │ Logo           ▢ [Tải lên] vuông ≥512px  │ │ │ (logo) LAVENDER SPA       │    │ │
│ │ Ảnh bìa        ▢ [Tải lên] 16:9          │ │ │ ▢ ảnh bìa                 │    │ │
│ │ Màu chủ đạo    [#b6457f] ■ [3]           │ │ │ [Đặt lịch][Gọi][Zalo]     │    │ │
│ │ Giới thiệu     [                       ] │ │ └───────────────────────────┘    │ │
│ │ [ ] Hiện giá tham khảo                   │ └──────────────────────────────────┘ │
│ │ Khách tự hủy trước  [24] giờ             │                                      │
│ │ Lời nhắc trước buổi [Đến sớm 10 phút…  ] │                                      │
│ └──────────────────────────────────────────┘                                      │
│ ┌ [4] Cơ sở công khai ─────────────────────────────────────────────────────────┐ │
│ │ Cơ sở          Công khai   SĐT công khai          Link Zalo           Thứ tự  │ │
│ │ Cơ sở Quận 1   [✓]         [028 xxxx] Dùng SĐT CS  [zalo.me/…]         [1]    │ │
│ │ Cơ sở Thủ Đức  [ ]         [         ]             [          ]        [2]    │ │
│ └──────────────────────────────────────────────────────────────────────────────┘ │
│ ┌ [5] Dịch vụ công khai ───────────────────────────────── [Tìm dịch vụ…]  ──────┐ │
│ │ Dịch vụ              Nhóm          Công khai  Mô tả công khai          Thứ tự  │ │
│ │ Trị nám Melasma      Điều trị      [✓]        [Sửa ✎] (đã điền sẵn)    [1]    │ │
│ │ Trẻ hóa HIFU         Nâng cơ       [✓]        [Sửa ✎]                  [2]    │ │
│ └──────────────────────────────────────────────────────────────────────────────┘ │
│                                                         [Hủy]  [Lưu thay đổi]     │
└────────────────────────────────────────────────────────────────────────────────────┘
```

1. Tab chỉ hiện khi gói có `customer_app` và người dùng có `portal.settings`. Công tắc bật app, link khách, nút sao chép/QR cần `all`. Bật khi chưa công bố cơ sở nào → cảnh báo "Khách chỉ thấy trang trống" (vẫn cho bật).
2. Xem trước dùng token của app khách với màu đang chọn (khung 390 px, không gọi API khách).
3. Màu không đạt AA → hiện màu đã làm tối + chú thích.
4. Quản lý `branch` chỉ thấy/sửa dòng cơ sở trong phạm vi; khối Thương hiệu và Dịch vụ chỉ đọc (`all` mới sửa).
5. Bật công bố lần đầu điền sẵn mô tả công khai từ mô tả dịch vụ, mở hộp sửa để nhân viên xem lại trước khi lưu. Dịch vụ lưu trữ không có trong bảng.
- Mobile 390 px: khối xếp dọc, bảng thành danh sách thẻ; xem trước ẩn sau nút "Xem trước".
- Lưu: một PUT mỗi khối có `version`; 409 → "Cài đặt vừa được người khác đổi, tải lại".

## 2. Hồ sơ khách › "App khách hàng" (nút + hộp thoại, D4)

```
┌─ Nguyễn Thu Hà ─── 09xx xxx 123 ──────────────── [Tạo lịch hẹn] [Gửi link app ▾] [1] ┐
│ App khách: Đã dùng · đăng nhập gần nhất 03/12/2026 [2]          [Đăng xuất app khách]│
└──────────────────────────────────────────────────────────────────────────────────────┘

 Hộp thoại "Gửi link app" [3]
┌──────────────────────────────────────────┐
│ Gửi link đăng nhập app cho khách         │
│ (•) Gửi qua Zalo (Cơ sở Quận 1)          │
│ ( ) Sao chép link                        │
│ ( ) Hiện mã QR (khách quét tại quầy)     │
│ Link dùng một lần, hết hạn sau 15 phút.  │
│                     [Hủy]  [Tạo link]    │
└──────────────────────────────────────────┘
```

1. Hiện khi gói có `customer_app`, app bật, người dùng có `customer.portal_invite` phủ khách.
2. "Chưa dùng app" / "Đã dùng · đăng nhập gần nhất <ngày>"; không thiết bị, không IP.
3. "Gửi qua Zalo" mờ kèm lý do khi khách không có hội thoại Zalo phù hợp. Sao chép/QR: link hiện **một lần** trong hộp thoại, đóng là mất; tạo link mới vô hiệu link cũ chưa dùng. "Đăng xuất app khách" có hộp xác nhận.

## 3. Hồ sơ khách › thẻ "Liệu trình" (gói, D7)

```
┌─ Thẻ: Tổng quan | Lịch sử | Hội thoại | Lịch hẹn | [Liệu trình] | Da & sức khỏe ─────┐
│ [1] [+ Tạo gói]                                    Lọc: (Đang dùng)(Đã xong)(Tất cả) │
│ ┌ Trị nám Melasma ───────────────────── Đang dùng · [2] Sắp hết ┐                    │
│ │ ███████████████░░░░  9/10 buổi · Hạn 31/03/2027 · Mọi cơ sở   │                    │
│ │ Giá tham khảo 18.500.000₫ · Tạo bởi Lan, 28/08/2026           │                    │
│ │ [3] Lượt dùng: 02/09 Tự động (lịch #…) · 16/09 Tự động · …     │                    │
│ │ [Trừ 1 buổi] [Hoàn 1 buổi] [Sửa] [Hủy gói]                    │                    │
│ └───────────────────────────────────────────────────────────────┘                    │
└──────────────────────────────────────────────────────────────────────────────────────┘

 Hộp thoại "Tạo gói liệu trình"
┌──────────────────────────────────────────┐
│ Dịch vụ        [Trị nám Melasma     ▾]   │
│ Số buổi        [10]                      │
│ Hạn dùng       [31/03/2027] (tùy chọn)   │
│ Cơ sở          [Mọi cơ sở ▾]             │
│ Giá tham khảo  [18.500.000] ₫ (chỉ hiện) │
│ Ghi chú nội bộ [                     ]   │
│ Không thu tiền trong hệ thống.           │
│                     [Hủy]  [Tạo gói]     │
└──────────────────────────────────────────┘
```

1. Nút cần `customer.package` phủ khách; xem thẻ cần `customer.view`.
2. Nhãn "Sắp hết" khi còn ≤ 1 buổi hoặc ≤ 14 ngày tới hạn (Q-83); "Hết hạn" khi quá `expires_on`.
3. Lịch sử lượt: ngày, loại (Tự động/Trừ tay/Hoàn), lịch hẹn liên kết, người, lý do. "Trừ 1 buổi"/"Hoàn 1 buổi" bắt buộc lý do. "Sửa" không đổi dịch vụ/số buổi khi đã có lượt. Thẻ Tổng quan của hồ sơ (demo "Liệu trình đang sử dụng · Gói 10 buổi · đã dùng 7/10") lấy từ đây.

## 4. Hồ sơ khách › "Da & sức khỏe": chỉ số buổi và "Chỉ nội bộ" (D6)

```
┌─ Buổi 18/11/2026 · Điện di & Dưỡng sáng (lịch #…) ────────────────────────────────┐
│ [1] Điểm sức khỏe da [76] /100   Mức sắc tố ( )Thấp (•)TB ( )Cao     [Lưu chỉ số] │
│ Ảnh: ▢ Trước  ▢ Sau   [2] [✓ Khách xem được] / [Chỉ nội bộ]          [+ Ảnh]     │
│ Ghi chú buổi: "Tông da đều hơn…"  [✓ Khách xem được]                             │
│ Ghi chú bác sỹ: "…"               [Chỉ nội bộ]                                   │
│ [3] Khách: Đã đồng ý xem trong app (05/12/2026)                                  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

1. Cần `customer.clinical.note` phủ khách; chỉ cho lịch hẹn của khách này; số 0–100, mức `low|medium|high`.
2. Công tắc theo từng ghi chú/ảnh; mặc định theo Q-78 (ghi chú buổi, ảnh mới: khách xem được; ghi chú bác sỹ: nội bộ; dữ liệu trước S10: nội bộ). Ảnh mới có ô chọn "Buổi (lịch hẹn)".
3. Trạng thái đồng ý xem trong app (chỉ đọc; khách tự đồng ý/rút trong app).

## 5. Hộp chat: kênh App (D5)

```
┌ Danh sách hội thoại ─────────────┐ ┌ Nguyễn Thu Hà · [App] Cơ sở Quận 1 ───────────┐
│ [1] (App) Nguyễn Thu Hà  2'      │ │ [2] Khách nhắn qua app khách hàng              │
│     Tôi muốn đổi giờ hẹn…        │ │ ... tin ...                                    │
│ (Zalo) Trần Mai          5'      │ │ [3] [Trả lời nhanh ▾] [Soạn tin…]   [Gửi]       │
│ Lọc kênh: (Tất cả)(Zalo)(App)    │ └────────────────────────────────────────────────┘
└──────────────────────────────────┘
```

1. Huy hiệu kênh "App"/"Zalo" trên mỗi hội thoại; bộ lọc kênh. Quy tắc chia khách, hàng chờ, chỉ định, SLA, push như Zalo.
2. Băng thông tin: không có trạng thái kết nối Zalo; không có nút "Gửi link đặt lịch qua Zalo" trong hội thoại app (khách đặt trong app).
3. Ô soạn, trả lời nhanh mẫu như hiện có; không đính kèm ảnh/tệp cho kênh App ở Phase 1 (nút ẩn). Trạng thái tin: Đang gửi → Đã gửi (không "Đã xem").
