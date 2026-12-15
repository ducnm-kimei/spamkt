# Wireframe: trang đặt lịch công khai

Brief: §8 bước 2, 3, 5 · Story: US-BKG-04, US-BKG-06, US-BKG-07, US-BKG-10 · Vai trò: Khách (không đăng nhập) · Cập nhật: 2026-11-14 (Q-37, Q-38, Q-42…Q-44 chốt)

**Đề xuất S18-01, chờ chủ dự án duyệt.**

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Booking.tsx` (`PublicBooking`), `index.css` (`.booking-page`, `.booking-brand`, `.steps`, `.service-options`, `.slots`, `.success-mark`). Trang **không** nằm trong khung app (`app-shell.md`): không sidebar, không menu, không chuông. Lấy từ demo: thẻ giữa trang, badge "ĐẶT LỊCH TRỰC TUYẾN", tiêu đề serif, ba bước, thẻ dịch vụ dạng radio, lưới nút giờ, dải giữ chỗ đếm ngược, trang cảm ơn. **Không** lấy: "LAVENDER" và câu chữ viết cứng (thay bằng tên/logo tenant; màu thương hiệu tenant theo Q-32, khi chưa chốt dùng token brand), chân "Dữ liệu mô phỏng", link "← Trở về ứng dụng", nút "Xem lịch trong ứng dụng demo", ô nhập SĐT trống (khách đã có hồ sơ, điền sẵn theo Q-42 (1a)), link chung `/book/<cơ sở>` (Q-38 (a), chốt 14/11: để sau), các cạnh hủy/từ chối thêm của demo (Q-37 (a)).

## Bước 1: Dịch vụ (mobile ≤ 40 cột)

```
┌──────────────────────────────────────┐
│ [1] (logo) TÊN SPA                   │
│ ┌──────────────────────────────────┐ │
│ │ ĐẶT LỊCH TRỰC TUYẾN              │ │
│ │ [2] Chào chị Ngọc Anh            │ │
│ │     09xx xxx 123                 │ │
│ │ [3] 1.Dịch vụ  2.Thời gian  3.TT │ │
│ │ Cơ sở: Cơ sở Quận 1              │ │
│ │ [4] ( ) Chăm sóc da cơ bản       │ │
│ │         60 phút · từ 350.000đ    │ │
│ │     (•) Peel da sinh học         │ │
│ │         45 phút · cần bác sỹ     │ │
│ │                                  │ │
│ │              [ Tiếp tục → ]      │ │
│ └──────────────────────────────────┘ │
│ [5] 08:00 – 20:00 · Cơ sở Quận 1     │
└──────────────────────────────────────┘
```

1. Tên + logo tenant (`tenants.name`, `settings.logoKey`); không tên người, không SĐT spa ngoài SĐT cơ sở nếu tenant nhập.
2. Điền sẵn tên hiển thị + SĐT che (**Q-42 (1a)**, chốt 14/11). Không có nút "Không phải tôi"; link sai người thì khách nhắn Zalo. Ở bước 3 khách sửa được tên/SĐT liên hệ (ô "Thông tin liên hệ khác", tùy chọn); giá trị chỉ lưu kèm yêu cầu, nhân viên xác nhận mới cập nhật hồ sơ (Q-42 (2a)).
3. Ba bước, bước hiện tại đậm; "Quay lại" ở bước 2, 3.
4. Cơ sở cố định theo link (cơ sở của hội thoại gửi link; không có ô chọn cơ sở, review PR #813). Dịch vụ đang bật ở cơ sở: tên, thời lượng (theo cơ sở), "cần bác sỹ"; giá tham khảo khi tenant nhập giá (Q-42 (3a); chữ "Giá tham khảo", định dạng VNĐ). Rỗng: "Cơ sở chưa mở đặt lịch trực tuyến cho dịch vụ nào."
5. Giờ mở cửa hôm nay của cơ sở.

## Bước 2: Thời gian

```
┌──────────────────────────────────────┐
│ Chuyên viên [Bất kỳ người phù hợp ▾] │
│ Chọn ngày   [15/11/2026        📅]   │
│ [6] [09:00][09:15][ 09:30 ][10:45]   │
│     [13:00][░░░░░][ 14:30 ][16:00]   │
│ Khung giờ đã kín được làm mờ.        │
│ [16] Giờ khác: [09:17] [Kiểm tra giờ]│
│ [7] ⟳ Đang tải khung giờ…            │
│              [Quay lại] [Tiếp tục →] │
└──────────────────────────────────────┘
```

6. Khung giờ từ API khả dụng (US-BKG-04), bước của cơ sở (mặc định 15 phút), chỉ giờ còn trống ở trạng thái bấm được; khung kín là nút `disabled` có nhãn đọc màn hình "đã kín". Ngày chọn được trong [hôm nay + đặt trước tối thiểu, hôm nay + đặt trước tối đa] của cơ sở. Chuyên viên: chỉ tên hiển thị của người có kỹ năng.
7. Bấm giờ → gọi giữ chỗ; thành công thì sang bước 3; 409 `SLOT_TAKEN` → toast "Giờ này vừa có người đặt, chọn giờ khác" và tải lại lưới; 429 → "Bạn thao tác quá nhanh, thử lại sau ít phút".
16. Chỉ khi `startMode = exact`: dưới lưới gợi ý hiện ô `Giờ khác: [09:17] [Kiểm tra giờ]` (nhập 24h, mọi phút tròn trong giờ mở cửa), đi cùng luồng giữ chỗ như bấm một khung giờ. API danh sách khung giờ không liệt kê từng phút; server vẫn kiểm đủ luật. `SLOT_UNAVAILABLE` → "Giờ này không đặt được, chọn giờ khác"; `START_NOT_ON_STEP` (chỉ ở chế độ `step`) → "Giờ này không nằm trên bước đặt lịch". Chế độ `step` giữ nguyên lưới gợi ý, không có ô giờ khác.
17. Trang công khai luôn chống trùng: không có `overlapPolicy` ghi đè, không bao giờ hiện hộp thoại xác nhận đặt chồng; trùng lịch chỉ trả `SLOT_TAKEN`.

## Bước 3: Thông tin + giữ chỗ

```
┌──────────────────────────────────────┐
│ Peel da sinh học · 15/11 14:30       │
│ Cơ sở Quận 1 · Chuyên viên: Bất kỳ   │
│ Ghi chú cho spa (tùy chọn)           │
│ [_______________________________]    │
│ [8] [✓] Tôi đồng ý cung cấp thông tin│
│     để TÊN SPA liên hệ xác nhận lịch │
│ [9] ⏱ Giữ chỗ 15 phút · còn 14:32    │
│        [Quay lại] [Xác nhận đặt lịch]│
└──────────────────────────────────────┘
```

8. Bắt buộc tích; văn bản theo phiên bản tenant (mặc định của nền tảng), lưu phiên bản + thời điểm kèm yêu cầu (Q-42 (4)). Không phải đồng ý da/sức khỏe (Q-28).
9. Đếm ngược theo mốc hết hạn server trả (không theo đồng hồ máy); hết giờ: "Đã hết thời gian giữ chỗ. Quay lại để chọn giờ.", nút gửi tắt. Gửi lỗi 409 `HOLD_EXPIRED` cùng thông báo; `BOOKING_ALREADY_OPEN` → sang trang cảm ơn của yêu cầu đang mở (không lộ chi tiết khác).

## Trang cảm ơn / xác nhận đề xuất

```
┌──────────────────────────────────────┐
│              ( ✓ )                   │
│ Yêu cầu đặt lịch đã được gửi         │
│ Peel da sinh học · 15/11 lúc 14:30   │
│ Cơ sở Quận 1                         │
│ [Chờ nhân viên xác nhận]             │
│ Spa sẽ nhắn Zalo khi có kết quả.     │
└──────────────────────────────────────┘

┌──────────────────────────────────────┐
│ [10] Spa đề xuất giờ mới             │
│ Peel da sinh học · Cơ sở Quận 1      │
│ Giờ bạn chọn: 15/11 14:30 (gạch)     │
│ Giờ đề xuất: 15/11 16:00             │
│ Xác nhận trước 15/11 16:00           │
│              [Xác nhận giờ mới]      │
│ Không phù hợp? Nhắn Zalo cho spa.    │
└──────────────────────────────────────┘
```

10. Link xác nhận đề xuất (US-BKG-10): token riêng của lịch, hết hiệu lực tại **min(thời điểm đề xuất + 24 giờ, giờ hẹn đề xuất)** (ví dụ đề xuất lúc 15/11 09:12 cho 15/11 16:00 → "Xác nhận trước 15/11 16:00"; đề xuất cho ngày 18/11 → "Xác nhận trước 16/11 09:12"); hết hiệu lực hoặc lịch rời `proposed` → trang không hợp lệ chung. Bấm xác nhận server vẫn kiểm lại khả dụng. Dùng được cả khi tenant tắt đặt lịch trực tuyến. Không có nút hủy (Q-43 (3)). Đã xác nhận → "Lịch hẹn đã được xác nhận"; giờ vừa kín → "Giờ này vừa kín, spa sẽ liên hệ lại"; hết hạn → trang link không hợp lệ chung.

## Trạng thái chung

- Link sai / hết hạn / tenant khác / đã thu hồi: **một** trang "Link không hợp lệ hoặc đã hết hạn. Vui lòng nhắn Zalo cho spa để nhận link mới." (cùng mã HTTP, cùng thân).
- Tenant chưa bật đặt lịch trực tuyến (mặc định tắt; Chủ sở hữu bật trong Cài đặt → Đặt lịch, Q-44 (a); chỉ áp link đặt lịch, không áp link xác nhận đề xuất) hoặc `suspended` (áp cả hai): "Spa tạm ngừng đặt lịch trực tuyến, vui lòng nhắn Zalo."
- Lỗi mạng: thông báo + "Thử lại", giữ lựa chọn đã nhập.
- Desktop (≥ 761 px): cùng thẻ, rộng tối đa 560 px giữa trang; lưới giờ 6 cột.
- Chế độ tối theo `prefers-color-scheme` (không có công tắc trên trang khách).
- Trang đặt `noindex`, không có script bên thứ ba, không phông tải từ ngoài.
