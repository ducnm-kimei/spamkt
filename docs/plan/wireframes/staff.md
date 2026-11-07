# Nhân viên: danh sách, chi tiết, role theo cơ sở

Mục đích: Chủ sở hữu / Quản lý tạo nhân viên, gán role ở từng cơ sở, khóa tài khoản và đăng xuất từ xa. Vai trò: Chủ sở hữu (`user.manage` all), Quản lý (`user.manage` branch). Story: US-TEN-07, US-TEN-10…13, US-TEN-05. Desktop là chính; mobile dùng được cho thao tác khóa nhanh.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Staff`, tab "Nhân viên"); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.5; task S3-00d. Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Theo demo: một mục menu "Nhân viên & quyền" hai tab ("Nhân viên" `/nhan-vien`, "Vai trò & quyền" `/vai-tro`), tiêu đề "Nhân viên & phân quyền" + "Đúng quyền, đúng phạm vi, dữ liệu luôn được bảo vệ.", nút "Mời nhân viên", bảng có avatar, mobile mỗi dòng thành thẻ có nhãn cột. **Giữ của sản phẩm:** bộ lọc, hạn mức gói, trang chi tiết với role theo từng cơ sở và phiên (demo đổi một vai trò ngay trong bảng: không lấy), trạng thái "Chờ kích hoạt".

## Desktop: danh sách

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ CÙNG NHAU TẠO NÊN KHÁC BIỆT   [ Nhân viên ] [ Vai trò & quyền ]   [1] Cơ sở: sidebar         │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Nhân viên (23)                                                         [2] [+ Thêm nhân viên]│
│ [3] Tìm: Tên, SĐT, email   Cơ sở: Tất cả ▾   Role: Tất cả ▾   Trạng thái: Đang làm ▾           │
├──────────────────────────────┬───────────────────────────────────┬──────────────┬────────────┤
│ Họ tên                       │ [4] Cơ sở · Role                  │ Trạng thái   │ Đăng nhập  │
├──────────────────────────────┼───────────────────────────────────┼──────────────┼────────────┤
│ Nguyễn Thị Lan  0912 345 678 │ Q.1 · Quản lý   Q.3 · Sale        │ ● Đang làm   │ 5 phút     │
│ Trần Văn Minh   minh@…       │ Toàn chuỗi · Bác sỹ               │ ● Đang làm   │ Hôm qua    │
│ Lê Thu Hà       0987 …       │ Q.1 · KTV                         │ ○ Chờ kích   │ —          │
│                              │                                   │   hoạt       │            │
│ Phạm Văn Nam    0903 …       │ Q.1 · Lễ tân (tùy chỉnh)          │ ⊘ Đã khóa    │ 12/10      │
├──────────────────────────────┴───────────────────────────────────┴──────────────┴────────────┤
│ [5] Đang dùng 21/30 tài khoản của gói                                     [Tải thêm]         │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Bộ chọn cơ sở (US-TEN-10): chỉ là bộ lọc hiển thị.
2. Ẩn nếu không có `user.manage`; khóa kèm tooltip "Đã dùng hết hạn mức tài khoản của gói" khi đầy.
3. Lọc + tìm (server, phân trang cursor 50). Quản lý chỉ thấy nhân viên có role ở cơ sở mình.
4. Mỗi cặp cơ sở–role một nhãn; role ở cơ sở ngoài phạm vi người xem hiện "Cơ sở khác".
5. Số dùng / hạn mức từ `subscriptions`.

Trạng thái rỗng: "Chưa có nhân viên nào. Thêm nhân viên đầu tiên". Lỗi tải: thông báo + "Thử lại".

## Desktop: chi tiết nhân viên

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Nhân viên                                                                                  │
│ Nguyễn Thị Lan   ● Đang làm                       [6] [Tạo link đặt lại mật khẩu] [Khóa TK] │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Thông tin                                                                       [Sửa]        │
│ SĐT 0912 345 678 · Email lan@spa.vn · Tạo 01/10/2026 bởi Chủ sở hữu                          │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [7] Role theo cơ sở                                                          [+ Thêm cơ sở]  │
│ ┌──────────────────────┬──────────────────────────────┬────────────────────────────────────┐ │
│ │ Cơ sở                │ Role                         │                                    │ │
│ ├──────────────────────┼──────────────────────────────┼────────────────────────────────────┤ │
│ │ Q.1 – 12 Lê Lợi      │ [Quản lý            ▾]       │ [Gỡ]                               │ │
│ │ Q.3 – 45 CMT8        │ [Sale               ▾]       │ [Gỡ]                               │ │
│ │ Thủ Đức              │ Cơ sở khác (không quản lý)   │                                    │ │
│ └──────────────────────┴──────────────────────────────┴────────────────────────────────────┘ │
│ [8] ! Role "Quản lý" có quyền customer.export mà bạn không có: không chọn được.              │
│                                                                     [Hủy]  [Lưu thay đổi]   │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [9] Thiết bị đăng nhập                                        [Đăng xuất tất cả thiết bị]    │
│ iPhone · Safari (PWA)    Đăng nhập 20/10 09:12   Dùng cuối 5 phút trước        [Đăng xuất]   │
│ Windows · Chrome         Đăng nhập 22/10 14:03   Dùng cuối hôm qua              [Đăng xuất]   │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

6. "Tạo link…" mở hộp hiện link **một lần** + nút Sao chép + "Link hết hạn sau 1 giờ" (US-TEN-05, Q-15). "Khóa TK" chỉ hiện khi mọi cơ sở của nhân viên nằm trong phạm vi của tôi (`permissions.md` §4.3); hộp xác nhận: "Khóa tài khoản và đăng xuất khỏi 2 thiết bị?". Chủ sở hữu cuối cùng: nút khóa bị vô hiệu kèm lý do.
7. Mỗi cơ sở tối đa một role; dòng "Toàn chuỗi" chỉ Chủ sở hữu thêm được. Danh sách role trong ô chọn chỉ gồm role tôi được gán (chống leo thang); server vẫn kiểm.
8. Lỗi `ROLE_ESCALATION` từ server liệt kê quyền vượt. `LAST_OWNER` → "Spa phải còn ít nhất một chủ sở hữu".
9. Danh sách phiên (US-TEN-06/07). Thiết bị đang dùng của chính tôi gắn nhãn "Thiết bị này".

## Thêm nhân viên (hộp thoại)

```
┌──────────────────────────────────────────────────────┐
│ Thêm nhân viên                                    ✕  │
│ Họ tên *        [                               ]    │
│ SĐT             [                               ]    │
│ Email           [                               ]    │
│                 Cần ít nhất SĐT hoặc email           │
│ Cơ sở – Role *  [Q.1 ▾]  [KTV ▾]          [+ thêm]   │
│                                                      │
│                              [Hủy]  [Tạo nhân viên]  │
├──────────────────────────────────────────────────────┤
│ [10] ✓ Đã tạo. Gửi link này cho Lan để tự đặt mật    │
│ khẩu (hết hạn sau 72 giờ, chỉ hiện một lần):         │
│ https://hoamai.spa.vn/kich-hoat#k=…   [Sao chép]     │
└──────────────────────────────────────────────────────┘
```

10. Token nằm sau `#` (không gửi lên server trong log truy cập); đóng hộp là mất link, phải tạo lại.

## Biến thể

- **Mobile (≤ 40 cột):** danh sách thành thẻ (tên, nhãn cơ sở–role, trạng thái); chi tiết xếp dọc; bảng role thành danh sách thẻ có nút "Đổi role".
- **Nhân viên không có `user.manage`:** mục "Nhân viên" không có trong menu; trang "Tài khoản của tôi" chỉ có thông tin, đổi mật khẩu và thiết bị đăng nhập.
