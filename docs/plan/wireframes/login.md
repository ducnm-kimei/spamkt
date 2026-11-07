# Đăng nhập (+ bước OTP, kích hoạt tài khoản)

Mục đích: nhân viên đăng nhập trên host của spa; bước OTP chỉ hiện khi tenant bật (mặc định tắt, Q-05); trang link kích hoạt/đặt lại mật khẩu (Q-15). Vai trò: mọi nhân viên. Story: US-TEN-01…05, US-AUD-01. Mobile-first; desktop chia đôi màn theo demo (khung "Desktop theo demo" ngay dưới).

**Chuẩn hình ảnh:** `docs/design/demo/src/main.tsx` (`Login`), `index.css` (`.login-page`, `.login-story`, `.login-form`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.1; task S3-00b (b3). Cùng khung cho OTP, kích hoạt, đặt lại mật khẩu. **Giữ của sản phẩm:** trường "Số điện thoại hoặc email", OTP, lỗi chung, "Quên mật khẩu?". **Không lấy:** chọn vai trò demo, mật khẩu điền sẵn, dòng "Dữ liệu giả…", link "Quản trị nền tảng (Super Admin)" (`ui-demo-gap.md` C-4, C-10).

## Desktop theo demo

```
┌───────────────────────────────────────────────┬──────────────────────────────────────────────┐
│ ✿ spamkt  SPA MARKETING                       │                                        [◐]   │
│                                               │ [✿]                                          │
│ VÌ MỌI KHÁCH HÀNG ĐỀU XỨNG ĐÁNG               │ [CHÀO MỪNG TRỞ LẠI]                          │
│ Chăm sóc bằng                                 │ Một ngày rạng rỡ                             │
│ sự thấu hiểu.        (serif, chữ lớn)         │ bắt đầu từ đây.                              │
│ Một không gian kết nối khách hàng, đội ngũ    │ Đăng nhập để vào không gian Spa Hoa Mai.     │
│ và hành trình phát triển spa của bạn.         │ Số điện thoại hoặc email                     │
│                         (hoa trang trí)       │ [                                      ]     │
│                                               │ Mật khẩu                                     │
│                                               │ [                                  ◉   ]     │
│                                               │ [        Đăng nhập  →                  ]     │
│ Spa Hoa Mai                                   │ Quên mật khẩu?                               │
└───────────────────────────────────────────────┴──────────────────────────────────────────────┘
```

Cột trái nền `hero`, tiêu đề `--font-display`; ẩn dưới 760 px (mobile chỉ còn logo + form như khung dưới). [◐] công tắc sáng/tối. Tên spa lấy theo host (chú thích 1).

## Mobile: bước 1, mật khẩu

```
┌──────────────────────────────────────┐
│ [1] (logo)  Spa Hoa Mai              │
│                                      │
│ Đăng nhập                            │
│ [2] Số điện thoại hoặc email         │
│ ┌──────────────────────────────────┐ │
│ │ 0912 345 678                     │ │
│ └──────────────────────────────────┘ │
│ [3] Mật khẩu                         │
│ ┌──────────────────────────────┬───┐ │
│ │ ••••••••••                   │ ◉ │ │
│ └──────────────────────────────┴───┘ │
│ [4] ! Sai thông tin đăng nhập.       │
│                                      │
│ [5] ┌──────────────────────────────┐ │
│     │          Đăng nhập           │ │
│     └──────────────────────────────┘ │
│ [6] Quên mật khẩu?                   │
└──────────────────────────────────────┘
```

1. Logo + tên hiển thị của tenant (US-TEN-08), lấy theo host; host lạ → trang 404 của nền tảng, không có form.
2. Một ô cho SĐT hoặc email (`inputmode` tự đổi khi gõ chữ số); không phân biệt định dạng `0912…`/`+84…`.
3. Nút hiện/ẩn mật khẩu có nhãn cho trình đọc màn hình.
4. Lỗi chung cho mọi trường hợp (sai, không tồn tại, bị khóa, tenant tạm ngưng) — không nói rõ lý do. 429 → "Thử lại sau N phút" (lấy từ `Retry-After`).
5. Nút bị khóa + vòng quay khi đang gửi; Enter gửi form.
6. "Quên mật khẩu?" mở hộp: "Nhờ quản lý tạo link đặt lại mật khẩu" (Q-15 (a)); khi có kênh Q-05 sẽ thành luồng tự đặt lại.

## Mobile: bước 2, OTP (chỉ khi tenant bật)

```
┌──────────────────────────────────────┐
│ ← Quay lại                           │
│ Nhập mã xác thực                     │
│ [7] Mã 6 số đã gửi tới 09xx xxx 678  │
│ ┌────┐┌────┐┌────┐┌────┐┌────┐┌────┐ │
│ │ 4  ││ 8  ││ 1  ││    ││    ││    │ │
│ └────┘└────┘└────┘└────┘└────┘└────┘ │
│ [8] Mã hết hạn sau 04:12             │
│ [9] Gửi lại mã (còn 2 lần)           │
│ ┌──────────────────────────────────┐ │
│ │            Xác nhận              │ │
│ └──────────────────────────────────┘ │
└──────────────────────────────────────┘
```

7. Đích gửi luôn che (SĐT `09xx xxx 678`, email `n•••@gmail.com`); kênh theo Q-05. Ô nhập hỗ trợ dán và `autocomplete="one-time-code"`.
8. Đếm ngược 5 phút; hết hạn → quay về bước 1.
9. Tối đa 3 lần/15 phút; sai 5 lần → "Vui lòng đăng nhập lại", quay về bước 1.

## Trang link kích hoạt / đặt lại mật khẩu

```
┌──────────────────────────────────────┐
│ (logo)  Spa Hoa Mai                  │
│ [10] Xin chào Nguyễn Thị Lan         │
│ Đặt mật khẩu để kích hoạt tài khoản  │
│ Mật khẩu mới                         │
│ ┌──────────────────────────────────┐ │
│ └──────────────────────────────────┘ │
│ [11] ✓ Ít nhất 10 ký tự              │
│      ✗ Không trùng SĐT/email         │
│ Nhập lại mật khẩu                    │
│ ┌──────────────────────────────────┐ │
│ └──────────────────────────────────┘ │
│ ┌──────────────────────────────────┐ │
│ │      Đặt mật khẩu và vào app     │ │
│ └──────────────────────────────────┘ │
└──────────────────────────────────────┘
```

10. Chỉ hiện tên; không hiện SĐT/email. Link hết hạn/đã dùng → thẻ "Link không còn hiệu lực. Nhờ quản lý tạo link mới."
11. Kiểm tra trực tiếp khi gõ; server vẫn kiểm lại.

## Biến thể và trạng thái

- **Desktop:** thẻ giữa màn hình, nền màu thương hiệu nhạt (token, không mã màu thô).
- **Đang tải:** khung xương cho logo/tên khi chưa có thông tin tenant.
- **Mất mạng:** banner "Không có kết nối" (Service Worker phục vụ trang offline của S0-11), nút đăng nhập bị khóa.
- **Đăng nhập xong:** vào trang chính với cơ sở mặc định (cơ sở gần nhất đã chọn trên thiết bị, US-TEN-10); nếu chưa cài PWA trên iPhone → gợi ý cài (PUSH, S3).
