# Wireframe: app khách hàng — màn không có trong mẫu

Brief: §1, §7, §8 · Story: US-KH-03…08, -13, -15, -16, -17, -18, -20 · Vai trò: Khách (chưa/đã đăng nhập) · Quyết định: `decisions/2026-12-05-customer-app.md` D2, D3, D4, D6, D8, D9, D11 · Cập nhật: 2026-12-05

**Chuẩn hình ảnh:** `docs/design/customer-app/mockup.html` (token, thẻ, nhãn, thanh dưới; kiểm kê ở `docs/design/customer-app/README.md`). Các màn có sẵn trong mẫu (Trang chủ đã đăng nhập, Liệu trình, chi tiết liệu trình, trình xem ảnh, Đơn hàng, Tin nhắn) **vẽ theo mẫu**, không lặp ở đây. Trang **không** dùng khung app nhân viên (`app-shell.md`). Mobile ≤ 440 px tràn màn; rộng hơn: cột giữa tối đa 480 px.

Ký hiệu: `[n]` chú thích bên dưới; `( )` lựa chọn; `[ Nút ]`; `▸` liên kết; `▢` ảnh.

## 1. Trang chủ khi chưa đăng nhập (`/khach/`)

```
┌──────────────────────────────────────┐
│ [1] (logo) LAVENDER SPA       [Đ.nhập]│
│ ┌──────────────────────────────────┐ │
│ │ [2] ▢ ảnh bìa                    │ │
│ │ Giới thiệu ngắn của spa (3 dòng) │ │
│ └──────────────────────────────────┘ │
│ [3] [Đặt lịch] [Gọi spa] [Zalo spa]  │
│ Cơ sở                        Xem ›   │
│ [4] ┌ Cơ sở Quận 1 ───────────────┐  │
│     │ 123 Nguyễn Huệ · Mở 9:00–20:00│ │
│     └─────────────────────────────┘  │
│ Dịch vụ                      Xem ›   │
│ [5] (Tất cả)(Chăm sóc da)(Điều trị)  │
│ ┌ Trị nám Melasma ────────── 60' ──┐ │
│ │ Điều trị sắc tố · từ 1.850.000₫  │ │
│ └──────────────────────────────────┘ │
│ [6] ┌ Thêm app vào màn hình chính ─┐ │
│     │ [Cài app]          [Để sau]  │ │
│     └──────────────────────────────┘ │
├──────────────────────────────────────┤
│ ✦Trang chủ  ❀Liệu trình  ▤Lịch hẹn  ✉Tin nhắn │
└──────────────────────────────────────┘
```

1. Thanh trên nền `--brand-soft`: logo + tên hiển thị (`portal_settings`); nút "Đăng nhập" (chữ, không icon đơn lẻ).
2. Ảnh bìa (tỉ lệ 16:9, không có thì gradient màu chủ đạo như hero của mẫu) + giới thiệu.
3. Ba nút: Đặt lịch (luồng §6), Gọi (`tel:` SĐT công khai), Zalo (link công khai). Nhiều cơ sở: Gọi/Zalo mở bảng chọn cơ sở; cơ sở không có SĐT/Zalo công khai thì ẩn nút.
4. Thẻ cơ sở công bố (tối đa 3, "Xem ›" mở §2). Một cơ sở: hiện thẳng thẻ, không có "Xem ›".
5. Chip nhóm dịch vụ (`services.category`), danh sách dịch vụ công bố; giá "từ … ₫" chỉ khi spa bật hiện giá và dịch vụ có giá.
6. Lời mời cài (US-KH-04): hiện sau khi nội dung đầu đã hiện; iPhone đổi chữ thành hướng dẫn "Chia sẻ › Thêm vào MH chính"; trình duyệt trong Zalo: "Mở bằng trình duyệt" + [Sao chép link].
- Thanh dưới giữ 4 tab (tab 3 là "Lịch hẹn" khi cờ Phase 2 tắt); tab 2–4 khi chưa đăng nhập hiện §4.

## 2. Cơ sở: danh sách và chi tiết (`/khach/co-so`, `/khach/co-so/<id>`)

```
┌──────────────────────────────────────┐
│ ‹  Cơ sở Quận 1                      │
│ ┌──────────────────────────────────┐ │
│ │ 📍 123 Nguyễn Huệ, Q.1, TP.HCM   │ │
│ │ [1] Giờ mở cửa                   │ │
│ │ T2–T7  9:00–20:00                │ │
│ │ CN     9:00–18:00                │ │
│ │ [2] Nghỉ 01/01/2027 (Tết Dương)  │ │
│ │ [Gọi 028 xxxx] [Nhắn Zalo]       │ │
│ └──────────────────────────────────┘ │
│ Dịch vụ tại cơ sở                    │
│ [3] Trị nám Melasma · 60' · từ …     │
│     Trẻ hóa HIFU · 90' · từ …        │
│ [Đặt lịch tại cơ sở này]             │
└──────────────────────────────────────┘
```

1. Từ `branch_opening_hours`, gộp ngày cùng giờ; hôm nay in đậm + "Đang mở"/"Đã đóng" theo giờ VN.
2. Ngày nghỉ trong 30 ngày tới (`branch_closures`), chỉ ngày và tên chung, không lý do nội bộ.
3. Dịch vụ công bố có `branch_services.enabled` ở cơ sở này. Danh sách cơ sở (`/khach/co-so`) là các thẻ như §1-4.

## 3. Dịch vụ: chi tiết (`/khach/dich-vu/<id>`)

```
┌──────────────────────────────────────┐
│ ‹  Trị nám chuyên sâu Melasma        │
│ ┌──────────────────────────────────┐ │
│ │ Điều trị sắc tố · 60 phút        │ │
│ │ [1] Giá tham khảo từ 1.850.000₫  │ │
│ │ [2] Mô tả công khai…             │ │
│ └──────────────────────────────────┘ │
│ Có tại: Cơ sở Quận 1, Cơ sở Thủ Đức  │
│ [Đặt lịch dịch vụ này]               │
└──────────────────────────────────────┘
```

1. Chỉ khi spa bật hiện giá và dịch vụ có giá; chữ "tham khảo" bắt buộc.
2. `portal_services.public_description`; trống thì ẩn khối.

## 4. Tab riêng tư khi chưa đăng nhập

```
┌──────────────────────────────────────┐
│ Liệu trình của tôi                   │
│ ┌──────────────────────────────────┐ │
│ │        ❀                         │ │
│ │ Đăng nhập để xem liệu trình,     │ │
│ │ lịch hẹn và nhắn tin với spa     │ │
│ │ [Đăng nhập]                      │ │
│ └──────────────────────────────────┘ │
└──────────────────────────────────────┘
```

Cùng một thẻ cho Liệu trình, Lịch hẹn, Tin nhắn (đổi icon/tiêu đề). Không hiện số liệu giả.

## 5. Đăng nhập (`/khach/dang-nhap`)

```
 5a Nhập SĐT                         5b Đã gửi
┌───────────────────────────┐      ┌───────────────────────────┐
│ ‹ Đăng nhập               │      │ ‹ Kiểm tra Zalo của bạn   │
│ [1] (logo) LAVENDER SPA   │      │ [3] Nếu số này đã nhắn    │
│ Số điện thoại             │      │ Zalo với spa, link đăng   │
│ [ 09xx xxx xxx        ]   │      │ nhập sẽ tới Zalo của bạn  │
│ [2] Link đăng nhập gửi    │      │ trong ít phút (hạn 15').  │
│ qua Zalo của spa.         │      │ Chưa nhận được?           │
│ [Gửi link đăng nhập]      │      │ [Gọi spa] [Nhắn Zalo spa] │
│                           │      │ [Gửi lại] (sau 60 giây)   │
└───────────────────────────┘      └───────────────────────────┘

 5c Mở link (#t=…)                   5d Link không dùng được
┌───────────────────────────┐      ┌───────────────────────────┐
│ (logo) LAVENDER SPA       │      │ Link đã hết hạn hoặc đã   │
│ [4] Đăng nhập vào app     │      │ được dùng.                │
│ [Đăng nhập]               │      │ [Gửi link mới]            │
│ Không phải bạn? Đóng trang│      │ [Liên hệ spa]             │
└───────────────────────────┘      └───────────────────────────┘
```

1. Thương hiệu spa; không nhắc tên khách.
2. SĐT sai cú pháp → lỗi dưới ô (422). Không có chữ "không tìm thấy" ở bất kỳ đâu (D3).
3. Một màn duy nhất cho mọi kết quả (D3, D4). "Gửi lại" khóa 60 giây.
4. Trang mở link **không** tự đăng nhập (Zalo xem trước link); bấm nút mới đổi. Xong thì về màn đang dở (bản nháp đặt lịch nếu có), không thì Trang chủ.

## 6. Đặt lịch (`/khach/dat-lich`)

```
┌──────────────────────────────────────┐
│ ‹ Đặt lịch          1.Dịch vụ 2.Giờ 3.Xác nhận │
│ Cơ sở: [Cơ sở Quận 1 ▾]   [1]        │
│ ( ) Chăm sóc da cơ bản · 60'         │
│ (•) Trị nám Melasma · 60'            │
│ ── bước 2 ──                         │
│ [2] T5 12 │ T6 13 │ T7 14 │ CN 15 ›  │
│ 09:00  10:30  [14:30]  16:00         │
│ ── bước 3 ──                         │
│ Trị nám Melasma · T5 12/12 · 14:30   │
│ Cơ sở Quận 1                         │
│ Ghi chú cho spa [            ]       │
│ [3] [Đặt lịch]                       │
│ [4] Giữ chỗ 15:00 phút               │
└──────────────────────────────────────┘
```

1. Một cơ sở: không có ô chọn. Mở từ dịch vụ/cơ sở thì điền sẵn.
2. Giờ trống từ `public/slots` (không giữ chỗ). Không còn giờ: "Hết chỗ trong ngày", gợi ý ngày kế.
3. Chưa đăng nhập: nút thành "Đăng nhập để đặt" → §5 → quay lại bước 3 với bản nháp. Đã đăng nhập: tạo giữ chỗ khi vào bước 3.
4. Đồng hồ giữ chỗ; hết giờ hoặc 409 `SLOT_TAKEN` → quay về bước 2 với thông báo. Xong: màn "Đã gửi yêu cầu · Chờ spa xác nhận" + [Bật thông báo] (§9) + [Xem lịch hẹn].

## 7. Lịch hẹn (tab 3 khi cờ Phase 2 tắt, D11)

```
┌──────────────────────────────────────┐
│ Lịch hẹn của tôi                     │
│ [ Sắp tới ] [ Lịch sử ]              │
│ ┌ 12 │ Laser Pico lần 3 ── Chờ duyệt ┐│
│ │ TH12│ 14:30 · Cơ sở Quận 1          ││
│ │ [1] [Nhắn spa để đổi/hủy]          ││
│ └────────────────────────────────────┘│
│ ┌ 20 │ HIFU toàn mặt ── Đã xác nhận ─┐│
│ │ TH12│ 10:00 · Cơ sở Quận 1          ││
│ │ [2] [Hủy lịch]  [Nhắn spa]         ││
│ └────────────────────────────────────┘│
│ ┌ 05 │ Peel da ── Đề xuất giờ khác ──┐│
│ │ [3] Spa đề xuất 06/01 · 15:00      ││
│ │ [Đồng ý giờ mới] [Nhắn spa]        ││
│ └────────────────────────────────────┘│
│ [Đặt lịch mới]                       │
└──────────────────────────────────────┘
```

1. Lịch Chờ duyệt không tự hủy (Q-37 (a), Q-81): chỉ "Nhắn spa" (mở Tin nhắn với câu điền sẵn).
2. "Hủy lịch" chỉ khi còn ≥ `cancel_min_hours`; hộp xác nhận + lý do tùy chọn. Quá hạn: "Đã quá hạn tự hủy, vui lòng nhắn spa".
3. Đề xuất giờ khác: chấp nhận như link token.
- Ô ngày dùng kiểu `.appt .date` của mẫu; nhãn: Chờ duyệt (`soon`), Đã xác nhận (`ok`), Hoàn thành (`done`), Từ chối/Đã hủy/Vắng mặt (`danger`). Tab Lịch sử phân trang khi cuộn.

## 8. Đồng ý xem dữ liệu da (`/khach/dong-y`)

```
┌──────────────────────────────────────┐
│ ‹ Xem ảnh và chỉ số da               │
│ [1] Spa lưu ảnh trước/sau, chỉ số da │
│ và ghi chú buổi làm của bạn. Bạn có  │
│ thể xem chúng trong app này.         │
│ • Chỉ bạn xem được trên app.         │
│ • Mỗi lần xem được ghi lại.          │
│ • Ảnh không lưu trên máy.            │
│ • Rút đồng ý trong Tài khoản.        │
│ Phiên bản văn bản: v2 (05/12/2026)   │
│ [2] [Tôi đồng ý]   [Để sau]          │
└──────────────────────────────────────┘
```

1. Nội dung theo `portal_settings.consent_text_version` (mặc định của hệ thống trong `vi.json`).
2. Đồng ý → quay lại chi tiết liệu trình, tải dữ liệu da. "Để sau" → chi tiết hiện ô khóa ("Xem ảnh và chỉ số da" mở lại màn này). Spa chưa ghi đồng ý lưu dữ liệu da (`clinical_data`) → màn khác: "Spa chưa có dữ liệu da của bạn để hiển thị" (không nút đồng ý).

## 9. Tài khoản (`/khach/tai-khoan`, mở từ chữ lồng ở thanh trên)

```
┌──────────────────────────────────────┐
│ ‹ Tài khoản                          │
│ TH  Nguyễn Thu Hà                    │
│     09xx xxx 123 · Cơ sở Quận 1      │
│ Thông báo                     [ ◯━ ] │
│ [1] Lịch hẹn, nhắc lịch, tin của spa │
│ Xem dữ liệu da: Đã đồng ý  [Rút lại] │
│ Liên hệ spa                      ›   │
│ [2] Sửa thông tin: nhờ spa cập nhật  │
│ [Đăng xuất]                          │
└──────────────────────────────────────┘
```

1. Bật thông báo xin quyền trình duyệt tại đây (không xin khi mở app). iPhone chưa cài app: hướng dẫn "Thêm vào MH chính để nhận thông báo".
2. Không sửa hồ sơ, không xóa tài khoản trong app ở Phase 1.

## 10. Tin nhắn: chọn cơ sở lần đầu (Q-79) và trạng thái chat

```
┌──────────────────────────────────────┐
│ Nhắn tin với spa                     │
│ Bạn muốn nhắn cơ sở nào?             │
│ ( ) Cơ sở Quận 1                     │
│ ( ) Cơ sở Thủ Đức                    │
│ [Tiếp tục]                           │
└──────────────────────────────────────┘
```

Chỉ hiện khi không xác định được cơ sở theo Q-79. Màn chat theo mẫu (`viewChat`) với thay đổi: tiêu đề = tên cơ sở + "Spa thường trả lời trong giờ mở cửa"; bong bóng spa không nhãn AI; chip là câu gợi ý cố định; tin gửi lỗi mạng hiện "Chưa gửi · Thử lại".

## 11. App chưa mở / tạm ngưng

```
┌──────────────────────────────────────┐
│ (logo mặc định)                      │
│ App của spa chưa mở.                 │
│ Vui lòng liên hệ trực tiếp spa.      │
└──────────────────────────────────────┘
```

Cùng một màn cho: gói không có `customer_app`, tenant tắt app, tenant tạm ngưng, host không phải tenant. Không lộ lý do, không tên spa khi tenant tạm ngưng.
