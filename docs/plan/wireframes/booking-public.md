# Wireframe: trang đặt lịch công khai

Brief: §8 bước 2, 3, 5 · Story: US-BKG-06, US-BKG-07, US-BKG-10 · Vai trò: Khách (không đăng nhập) · Cập nhật: 2026-11-14

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Booking.tsx` (`PublicBooking`), `index.css` (`.booking-page`, `.booking-brand`, `.steps`, `.service-options`, `.slots`, `.success-mark`). Trang **không** nằm trong khung app (`app-shell.md`): không sidebar, không menu, không chuông. Lấy từ demo: thẻ giữa trang, badge "ĐẶT LỊCH TRỰC TUYẾN", tiêu đề serif, ba bước, thẻ dịch vụ dạng radio, lưới nút giờ, dải giữ chỗ đếm ngược, trang cảm ơn. **Không** lấy: "LAVENDER" và câu chữ viết cứng (thay bằng tên/logo tenant; màu thương hiệu tenant theo Q-32, khi chưa chốt dùng token brand), chân "Dữ liệu mô phỏng", link "← Trở về ứng dụng", nút "Xem lịch trong ứng dụng demo", ô nhập SĐT trống (khách đã có hồ sơ, điền sẵn theo Q-42), link chung `/book/<cơ sở>` (Q-38).

## Bước 1: Dịch vụ (mobile ≤ 40 cột)

```
┌──────────────────────────────────────┐
│ [1] (logo) TÊN SPA                   │
│ ┌──────────────────────────────────┐ │
│ │ ĐẶT LỊCH TRỰC TUYẾN              │ │
│ │ [2] Chào chị Ngọc Anh            │ │
│ │     09xx xxx 123                 │ │
│ │ [3] 1.Dịch vụ  2.Thời gian  3.TT │ │
│ │ Chọn cơ sở  [Cơ sở Quận 1   ▾]   │ │
│ │ [4] ( ) Chăm sóc da cơ bản       │ │
│ │         60 phút · 15 phút dọn    │ │
│ │     (•) Peel da sinh học         │ │
│ │         45 phút · cần bác sỹ     │ │
│ │                                  │ │
│ │              [ Tiếp tục → ]      │ │
│ └──────────────────────────────────┘ │
│ [5] 08:00 – 20:00 · Cơ sở Quận 1     │
└──────────────────────────────────────┘
```

1. Tên + logo tenant (`tenants.name`, `settings.logoKey`); không tên người, không SĐT spa ngoài SĐT cơ sở nếu tenant nhập.
2. Điền sẵn theo **Q-42** (mặc định: tên hiển thị + SĐT che). Không có nút "Không phải tôi"; link sai người thì khách nhắn Zalo.
3. Ba bước, bước hiện tại đậm; "Quay lại" ở bước 2, 3.
4. Dịch vụ đang bật ở cơ sở: tên, thời lượng (theo cơ sở), "cần bác sỹ"; giá tham khảo chỉ khi Q-42 (3) chọn hiện. Rỗng: "Cơ sở chưa mở đặt lịch trực tuyến cho dịch vụ nào."
5. Giờ mở cửa hôm nay của cơ sở.

## Bước 2: Thời gian

```
┌──────────────────────────────────────┐
│ Chuyên viên [Bất kỳ người phù hợp ▾] │
│ Chọn ngày   [15/11/2026        📅]   │
│ [6] [09:00][09:15][ 09:30 ][10:45]   │
│     [13:00][░░░░░][ 14:30 ][16:00]   │
│ Khung giờ đã kín được làm mờ.        │
│ [7] ⟳ Đang tải khung giờ…            │
│              [Quay lại] [Tiếp tục →] │
└──────────────────────────────────────┘
```

6. Khung giờ từ API khả dụng (US-BKG-04), bước 15 phút, chỉ giờ còn trống ở trạng thái bấm được; khung kín là nút `disabled` có nhãn đọc màn hình "đã kín". Ngày chọn được trong [hôm nay + đặt trước tối thiểu, hôm nay + đặt trước tối đa] của cơ sở. Chuyên viên: chỉ tên hiển thị của người có kỹ năng.
7. Bấm giờ → gọi giữ chỗ; thành công thì sang bước 3; 409 `SLOT_TAKEN` → toast "Giờ này vừa có người đặt, chọn giờ khác" và tải lại lưới; 429 → "Bạn thao tác quá nhanh, thử lại sau ít phút".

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

8. Văn bản và cách lưu theo Q-42 (4); bắt buộc tích.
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
│ Giữ tới 16/11 09:12                  │
│              [Xác nhận giờ mới]      │
│ Không phù hợp? Nhắn Zalo cho spa.    │
└──────────────────────────────────────┘
```

10. Link xác nhận đề xuất (US-BKG-10): token riêng của lịch. Đã xác nhận → "Lịch hẹn đã được xác nhận"; giờ vừa kín → "Giờ này vừa kín, spa sẽ liên hệ lại"; hết hạn → trang link không hợp lệ chung.

## Trạng thái chung

- Link sai / hết hạn / tenant khác / đã thu hồi: **một** trang "Link không hợp lệ hoặc đã hết hạn. Vui lòng nhắn Zalo cho spa để nhận link mới." (cùng mã HTTP, cùng thân).
- Tenant tắt đặt lịch trực tuyến (Q-44) hoặc `suspended`: "Spa tạm ngừng đặt lịch trực tuyến, vui lòng nhắn Zalo."
- Lỗi mạng: thông báo + "Thử lại", giữ lựa chọn đã nhập.
- Desktop (≥ 761 px): cùng thẻ, rộng tối đa 560 px giữa trang; lưới giờ 6 cột.
- Chế độ tối theo `prefers-color-scheme` (không có công tắc trên trang khách).
- Trang đặt `noindex`, không có script bên thứ ba, không phông tải từ ngoài.
