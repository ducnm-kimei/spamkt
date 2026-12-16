# Wireframe: app khách hàng — màn không có trong mẫu

Brief: §1, §7, §8 · Story: US-KH-03…08, -13, -15…18, -20 · Vai trò: Khách (chưa/đã đăng nhập) · Chuẩn: `decisions/2026-12-07-customer-app-unified.md` U1–U16 > ADR 0002 §3–8; ERD §18, permissions §7.12 · Cập nhật: 2026-12-07

**Chuẩn hình ảnh:** `docs/design/customer-app/mockup.html` (token, thẻ, nhãn; kiểm kê ở `docs/design/customer-app/README.md`), trừ tab Tin nhắn đã bỏ. Trang chủ đã đăng nhập, Liệu trình, chi tiết, trình xem ảnh, Đơn hàng theo mẫu; mọi shell có bốn tab Trang chủ / Liệu trình / Lịch hẹn (Đơn hàng khi cờ bật) / Tài khoản. Không dùng khung nhân viên (`app-shell.md`). Mobile ≤ 440 px tràn màn; rộng hơn: cột giữa tối đa 480 px.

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
│ Gói dịch vụ                  Xem ›   │
│ [7] ┌ [ảnh] Trị nám 10 buổi ────────┐ │
│     │ 6 buổi chăm sóc + 4 điều trị │ │
│     └──────────────────────────────┘ │
│ [6] ┌ Thêm app vào màn hình chính ─┐ │
│     │ [Cài app]          [Để sau]  │ │
│     └──────────────────────────────┘ │
├──────────────────────────────────────┤
│Trang chủ│Liệu trình│Lịch hẹn│Tài khoản│
└──────────────────────────────────────┘
```

1. Thanh trên nền `--brand-soft`: logo + tên hiển thị (`portal_settings`); nút "Đăng nhập" (chữ, không icon đơn lẻ).
2. Ảnh bìa (tỉ lệ 16:9, không có thì gradient màu chủ đạo như hero của mẫu) + giới thiệu.
3. Ba nút: Đặt lịch (luồng §6), Gọi (`tel:` SĐT công khai), Zalo (link công khai). Nhiều cơ sở: Gọi/Zalo mở bảng chọn cơ sở; cơ sở không có SĐT/Zalo công khai thì ẩn nút.
4. Thẻ cơ sở công bố (tối đa 3, "Xem ›" mở §2). Một cơ sở: hiện thẳng thẻ, không có "Xem ›".
5. Chip nhóm dịch vụ (`services.category`), danh sách dịch vụ công bố; giá "từ … ₫" chỉ khi spa bật hiện giá và dịch vụ có giá.
6. Lời mời cài (US-KH-04): hiện sau khi nội dung đầu đã hiện; iPhone đổi chữ thành hướng dẫn "Chia sẻ › Thêm vào MH chính"; trình duyệt trong Zalo: "Mở bằng trình duyệt" + [Sao chép link].
7. Gói dịch vụ công bố (US-KH-21): tối đa 2 thẻ (ảnh + tên + tóm tắt các dòng dịch vụ); "Xem ›" mở §3b; spa chưa công bố gói nào thì ẩn cả khối.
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

## 3b. Gói dịch vụ công khai (`/khach/goi-dich-vu`, `/khach/goi-dich-vu/<id>`)

```
┌──────────────────────────────────────┐
│ ‹  Gói dịch vụ                        │
│ ┌ [ảnh] Trị nám Melasma 10 buổi ────┐ │
│ │ 6 buổi chăm sóc + 4 buổi điều trị │ │
│ │ Giá tham khảo 18.500.000₫          │ │
│ └───────────────────────────────────┘ │
│ ┌ [ảnh] Trẻ hóa HIFU 5 buổi ────────┐ │
│ │ 5 buổi trẻ hóa da · mô tả…         │ │
│ └───────────────────────────────────┘ │
└──────────────────────────────────────┘
┌──────────────────────────────────────┐
│ ‹  Trị nám Melasma 10 buổi            │
│ ┌───────────────────────────────────┐ │
│ │ [1] Ảnh gói (16:9)                 │ │
│ │ Mô tả công khai của spa…           │ │
│ │ Gồm:                               │ │
│ │ • Chăm sóc da cơ bản — 6 buổi      │ │
│ │ • Điều trị nám chuyên sâu — 4 buổi │ │
│ │ [2] Giá tham khảo 18.500.000₫      │ │
│ └───────────────────────────────────┘ │
│ [3] [Đặt lịch] [Gọi spa] [Zalo spa]   │
└──────────────────────────────────────┘
```

1. Chỉ gói đã công bố (`portal_packages.published`), đang dùng và **mọi** dịch vụ của gói còn đang dùng (US-KH-21); chưa công bố/khác tenant → 404. Ảnh URL ký 1 giờ, không có thì gradient màu chủ đạo.
2. Giá chỉ khi spa bật hiện giá và gói có giá tham khảo; chữ "tham khảo" bắt buộc; không có nút mua/thanh toán.
3. "Đặt lịch" đi luồng §6 như dịch vụ đơn; trừ buổi chỉ xảy ra khi lịch hoàn thành (US-KH-10), không trừ ở đây.

## 4. Tab riêng tư khi chưa đăng nhập

```
┌──────────────────────────────────────┐
│ Liệu trình của tôi                   │
│ ┌──────────────────────────────────┐ │
│ │        ❀                         │ │
│ │ Đăng nhập để xem liệu trình,     │ │
│ │ lịch hẹn và tài khoản của bạn    │ │
│ │ [Đăng nhập]                      │ │
│ └──────────────────────────────────┘ │
└──────────────────────────────────────┘
```

Cùng một thẻ cho Liệu trình, Lịch hẹn, Tài khoản (đổi icon/tiêu đề). Không hiện số liệu giả. Liên hệ §10 luôn công khai.

## 5. Đăng nhập (`/khach/dang-nhap`)

```
  5a Hằng ngày
┌───────────────────────────┐
│ ‹ (logo) LAVENDER SPA      │
│ [1] SĐT [             ]    │
│ Mật khẩu [            ]    │
│ [Đăng nhập]               │
│ [Đăng ký] [Quên mật khẩu] │
└───────────────────────────┘
  5b Đăng ký / Quên mật khẩu
┌──────────────────────────────────────┐
│ SĐT [              ] [Nhận mã Zalo] │
│ [2] Kiểm tra Zalo hoặc nhờ spa      │
│ cấp mã tại quầy. [Gọi] [Mở Zalo]    │
│ Mã [      ] [Xác minh]              │
│ Hết hạn/sai: Mã không dùng được.    │
│ [Gửi lại sau 60s] · Khóa sau 5 sai  │
└──────────────────────────────────────┘
  5c Sau mã đúng (ticket đúng mục đích)
┌──────────────────────────────────────┐
│ [3] Họ tên [                     ] │
│ Mật khẩu [            ] [Xác nhận] │
│ [ ] Đồng ý điều khoản  [Đăng ký]    │
│ Đặt lại: chỉ mật khẩu mới [Lưu]    │
└──────────────────────────────────────┘
```

1. Login SĐT + mật khẩu; lỗi thống nhất, khóa tăng dần; sai cú pháp SĐT → 422 dưới ô. Không tự điền PII vào URL/storage.
2. Start `register|reset` luôn cùng 202/body cho số đúng cú pháp, không lộ CRM/giao nhận; remote 6 số/5 phút/5 sai, resend 60s; quầy mã/QR một lần 15 phút. Sender rớt/quota → thử lại/mã quầy, không báo đã gửi thành công.
3. Mã đúng mới cấp ticket ngắn hạn một lần bound tenant/SĐT/purpose; register mở họ tên + mật khẩu + điều khoản, reset chỉ mở mật khẩu mới và cắt mọi phiên cũ. Proof đã dùng/hết hạn/sai purpose → lỗi chung, xin mã mới; không secret trong log/history/audit/echo/outbox.
4. Đăng ký xong là đã liên kết hồ sơ (A1), không có màn đối chiếu hay trạng thái chưa liên kết; quay về nháp đặt lịch không PII.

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
3. Chưa đăng nhập: "Đăng nhập để đặt" → §5 → quay lại bản nháp. Server kiểm phiên + ownership hợp lệ + công bố/khả dụng trước hold 15 phút ở bước 3.
4. Đồng hồ giữ chỗ; hết giờ hoặc 409 `SLOT_TAKEN` → quay về bước 2 với thông báo. Xong: màn "Đã gửi yêu cầu · Chờ spa xác nhận" + [Bật thông báo] (§9) + [Xem lịch hẹn].

## 7. Lịch hẹn (tab 3 khi cờ Phase 2 tắt, U5/U12)

```
┌──────────────────────────────────────┐
│ Lịch hẹn của tôi                     │
│ [ Sắp tới ] [ Lịch sử ]              │
│ ┌ 12 │ Laser Pico lần 3 ── Chờ duyệt ┐│
│ │ TH12│ 14:30 · Cơ sở Quận 1          ││
│ │ [1] [Gọi/Mở Zalo để đổi/hủy]       ││
│ └────────────────────────────────────┘│
│ ┌ 20 │ HIFU toàn mặt ── Đã xác nhận ─┐│
│ │ TH12│ 10:00 · Cơ sở Quận 1          ││
│ │ [2] [Gọi spa]  [Mở Zalo]          ││
│ └────────────────────────────────────┘│
│ ┌ 05 │ Peel da ── Đề xuất giờ khác ──┐│
│ │ [3] Spa đề xuất 06/01 · 15:00      ││
│ │ [Đồng ý giờ mới] [Liên hệ spa]     ││
│ └────────────────────────────────────┘│
│ [Đặt lịch mới]                       │
└──────────────────────────────────────┘
```

1. Không tự hủy ở mọi trạng thái; gọi/mở Zalo cơ sở công bố để nhờ spa đổi/hủy (§10), không route hủy hay ngưỡng cấu hình.
2. Trong app luôn hiện lịch/trạng thái giao nhận; "Chưa báo khách" khi Zalo chưa gửi được, không coi queued hay push thành công là đã báo Zalo.
3. Chấp nhận đề xuất qua phiên/ownership hợp lệ, cùng luật booking token, kiểm version/khả dụng; 409 → tải lại đề xuất, 404 → không tìm thấy. Luồng `/dat-lich/<token>` giữ nguyên.
- Ô ngày dùng kiểu `.appt .date` của mẫu; nhãn: Chờ duyệt (`soon`), Đã xác nhận (`ok`), Hoàn thành (`done`), Từ chối/Đã hủy/Vắng mặt (`danger`). Tab Lịch sử phân trang khi cuộn.

## 7b. Liệu trình của tôi (tab 2 khi đã đăng nhập, US-KH-12)

```
┌──────────────────────────────────────┐
│ Liệu trình của tôi                    │
│ [1] 2 gói đang dùng · đã làm 6/15     │
│ ┌ Trị nám Melasma 10 buổi ───────────┐│
│ │ Đang dùng · [2] Sắp hết            ││
│ │ Chăm sóc da   ●●●●○○ 4/6           ││
│ │ Điều trị nám  ●●○○ 2/4             ││
│ │ Hạn 31/03/2027 · Buổi tới 20/12    ││
│ └─────────────────────────────────────┘│
│ ┌ Trẻ hóa HIFU 5 buổi ───────────────┐│
│ │ Đang dùng · 2/5 · Buổi tới 02/01   ││
│ └─────────────────────────────────────┘│
└──────────────────────────────────────┘
 Chi tiết gói
┌──────────────────────────────────────┐
│ ‹  Trị nám Melasma 10 buổi            │
│ Chăm sóc da 4/6 · Điều trị nám 2/4    │
│ ┌ Dòng thời gian ─────────────────────┐│
│ │ 16/12 Điều trị nám (tự động)         ││
│ │ 09/12 Chăm sóc da (tự động)         ││
│ │ 02/12 Chăm sóc da (trừ tay)         ││
│ └─────────────────────────────────────┘│
│ Buổi sắp tới: 20/12 14:30 · Cơ sở Q.1 │
└──────────────────────────────────────┘
```

1. Thẻ tổng đếm gói đang dùng + tổng buổi đã làm/còn lại của khách; trống → thông báo đúng, không số liệu giả.
2. Tiến độ **từng dòng dịch vụ** lấy từ sổ lượt (G1); nhãn Đang dùng/Xong/Hết hạn/Sắp hết theo **tổng gói** (G2, A5); giá tham khảo/ghi chú nội bộ không hiện (US-KH-12).
3. Chi tiết: dòng thời gian buổi đã làm (ngày, tên dịch vụ, tự động/tay không lộ chi tiết nội bộ), buổi sắp tới lấy lịch đã đặt cùng dịch vụ; phần này không cần đồng ý dữ liệu da (consent chỉ mở §8 cho ảnh/chỉ số).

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
2. Chỉ customer đã liên kết, cả `clinical_data` và `portal_clinical_view` granted mới tải; thiếu → 403/ô khóa. "Để sau" → tiến độ vẫn hiện, dữ liệu da khóa; thiếu consent lưu → "Cần spa hỗ trợ xác nhận đồng ý lưu dữ liệu da", không nói chưa có dữ liệu. Mỗi view audit cùng transaction; ảnh ký ≤ 300s/no-store/SW không cache, internal không trả; visibility chưa chốt thì đóng quyền xem.

## 9. Tài khoản (`/khach/tai-khoan`, tab thứ tư)

```
┌──────────────────────────────────────┐
│ ‹ Tài khoản                          │
│ TH  Nguyễn Thu Hà                    │
│     09xx xxx 123 · Cơ sở Quận 1      │
│ [Đổi mật khẩu] [Quên mật khẩu]      │
│ Thông báo                     [ ◯━ ] │
│ [1] Chỉ lịch hẹn và nhắc lịch        │
│ Xem dữ liệu da: Đã đồng ý  [Rút lại] │
│ Liên hệ spa                      ›   │
│ [2] Sửa thông tin: nhờ spa cập nhật  │
│ [Đăng xuất]                          │
├──────────────────────────────────────┤
│Trang chủ│Liệu trình│Lịch hẹn│Tài khoản│
└──────────────────────────────────────┘
```

1. Xin push riêng sau cài hoặc khi chủ động bật, không xin lúc mở. iPhone chưa cài → hướng dẫn cài; bị từ chối/không hỗ trợ → chỉ dẫn cài đặt, lịch trong app/Zalo vẫn dùng. Subscription account/session/audience riêng nhân viên; kiểm đúng chủ lịch/phiên lúc gửi/mở; riêng tư tenant → nội dung chung không giờ hẹn, không quảng cáo/chat.
2. Đổi mật khẩu cần mật khẩu hiện tại; quên → §5 reset. Rút consent → lần xem sau 403; logout thu hồi phiên và bỏ push, về đăng nhập giữ nháp không PII. Không sửa/xóa hồ sơ ở Phase 1; yêu cầu qua spa.

## 10. Liên hệ spa bên ngoài app (U4)

```
┌──────────────────────────────────────┐
│ Liên hệ spa                          │
│ Bạn muốn liên hệ cơ sở nào?          │
│ ( ) Cơ sở Quận 1                     │
│ ( ) Cơ sở Thủ Đức                    │
│ [Gọi] [Mở Zalo] [Sao chép liên hệ]   │
└──────────────────────────────────────┘
```

Mở từ Trang chủ/Tài khoản/Lịch hẹn, không cần login; một cơ sở thì bỏ chọn. Chỉ dùng tel/URL Zalo công bố, không truyền secret/PII khách. Thiếu liên hệ → ẩn nút + "Spa chưa công bố liên hệ"; mở ứng dụng ngoài lỗi → hướng dẫn sao chép, không báo gửi thành công. Không tab chat/composer/polling/unread/AppChannel hay AI.

## 11. App chưa mở / tạm ngưng

```
┌──────────────────────────────────────┐
│ (logo mặc định)                      │
│ App của spa chưa mở.                 │
│ Vui lòng liên hệ trực tiếp spa.      │
└──────────────────────────────────────┘
```

Cùng một màn cho: gói không có `customer_app`, tenant tắt app, tenant tạm ngưng, host không phải tenant. Không lộ lý do, không tên spa khi tenant tạm ngưng.

**Trạng thái chung (kiểm ở S14-03, thiết bị S14-04):** loading skeleton không số giả; catalog/gói/lịch trống → thông báo đúng + hành động công khai phù hợp; offline chỉ vỏ app, không API/ảnh clinical cache hay queue ghi; lỗi mạng → Thử lại, không báo đã đặt/gửi. API unavailable → màn trên; 401 → §5 giữ nháp, 403 → thiếu quyền/consent và trợ giúp, 404 → không tìm thấy (không lộ khách/tenant/cơ sở khác). URL ảnh hết hạn chỉ xin lại sau guard/consent/audit. Tiến độ gói từ lượt append-only; ngưỡng gia hạn, visibility và grant chi tiết chưa xác nhận. Đây là wireframe Markdown; ca test tương lai truy vết đủ 20 story ở KH-customer-app.md, không yêu cầu runtime test/ảnh chụp ở phase tài liệu này.
