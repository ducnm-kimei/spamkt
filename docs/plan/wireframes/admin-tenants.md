# Super Admin: danh sách tenant, tạo tenant, chi tiết

Mục đích: nhà cung cấp tạo và quản lý tenant, gói cước, tên miền. Chạy trên host riêng (`PLATFORM_HOST`, dev `admin.spa.localhost`). Vai trò: Super Admin. Story: US-ADM-01…06, US-AUD-03. Desktop. Không có màn nào hiện dữ liệu khách, tin nhắn hay danh sách nhân viên của tenant.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Admin`), `index.css` (`.admin-page`, `.admin-top`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.8; task S3-00e. Theo demo: đầu trang riêng (logo "spamkt · NỀN TẢNG", menu Tenant / Kênh Zalo), dải khóa "Super Admin không xem được khách hàng, tin nhắn hoặc nhân viên của tenant; không đăng nhập thay người dùng." trên mọi trang, thẻ số (chỉ số đếm đã đọc được), bảng có thẻ mobile, hộp thoại/sheet theo `app-shell.md`. **Không lấy** (`ui-demo-gap.md` C-10): đổi gói/tạm ngưng ngay trong bảng không xác nhận, tên cơ sở trong danh sách sức khỏe, biểu đồ "Tăng trưởng cơ sở", link về trang đăng nhập spa.

## Danh sách tenant

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ spamkt · Quản trị nền tảng                                         admin@spamkt.vn  [Thoát]  │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Tenant (48)                                                               [+ Tạo tenant]     │
│ [1] Tìm tên/slug [            ]   Trạng thái: Tất cả ▾   Gói: Tất cả ▾                       │
├────────────────────┬──────────────────────────┬──────────┬──────────┬──────────┬─────────────┤
│ Tên spa            │ [2] Tên miền             │ Gói      │ Cơ sở    │ User     │ Trạng thái  │
├────────────────────┼──────────────────────────┼──────────┼──────────┼──────────┼─────────────┤
│ Spa Hoa Mai        │ hoamai.<gốc>  +1         │ Chuỗi 5  │ 3/5      │ 21/30    │ ● Hoạt động │
│ Thẩm mỹ Ngọc Anh   │ ngocanh.<gốc>            │ Dùng thử │ 1/1      │ 4/5      │ ● Hoạt động │
│ Bella Spa          │ bella.<gốc>              │ Chuỗi 5  │ 6/5 [3]  │ 40/30    │ ⊘ Tạm ngưng │
├────────────────────┴──────────────────────────┴──────────┴──────────┴──────────┴─────────────┤
│                                                                            [Tải thêm]        │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Lọc ở server, phân trang cursor.
2. `<gốc>` = `TENANT_ROOT_DOMAIN` (Q-03); "+1" = số tên miền riêng.
3. Vượt hạn mức (sau khi hạ gói) tô cảnh báo. Số cơ sở/user lấy từ bộ đếm trong `subscriptions` (Q-14), không đọc bảng nhân viên.

## Tạo tenant

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Tenant   Tạo tenant mới                                                                    │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Spa                                                                                          │
│   Tên spa *       [Spa Hoa Mai                     ]                                         │
│   Slug *          [hoamai        ] .<gốc>   [4] ✓ Còn trống                                  │
│   Gói *           [Chuỗi 5 ▾]   Cơ sở tối đa [5 ]  User tối đa [30 ]  (mặc định theo gói)    │
│ Cơ sở đầu tiên                                                                               │
│   Tên cơ sở *     [Q.1 – 12 Lê Lợi                 ]                                         │
│ Chủ sở hữu                                                                                   │
│   Họ tên *        [Nguyễn Văn Hùng                 ]                                         │
│   SĐT             [0909 111 222    ]   Email [hung@hoamai.vn       ]   (ít nhất một)         │
│                                                                  [Hủy]  [Tạo tenant]         │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [5] ✓ Đã tạo Spa Hoa Mai. Gửi link kích hoạt cho chủ sở hữu (hết hạn 72 giờ, chỉ hiện một   │
│ lần): https://hoamai.<gốc>/kich-hoat#k=…                                    [Sao chép]       │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

4. Kiểm slug khi gõ (định dạng, danh sách cấm, trùng); server kiểm lại trong transaction.
5. Một transaction (US-ADM-02); lỗi → không tạo gì, thông báo theo `code` (`SLUG_TAKEN`, `DOMAIN_TAKEN`…). Cách cấp link theo Q-15.

## Chi tiết tenant

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Tenant   Spa Hoa Mai   ● Hoạt động                                   [6] [Tạm ngưng]       │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Gói và hạn mức                                                                    [Sửa]      │
│   Chuỗi 5 · Cơ sở 3/5 · User 21/30 · Từ 01/10/2026, không hạn                                │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Tên miền                                                                   [+ Thêm tên miền] │
│   hoamai.<gốc>        Mặc định                                                               │
│   [7] hoamai.vn       Thêm 15/10   TLS: cấu hình ở S9                        [Gỡ]            │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Chủ sở hữu                                                                                   │
│   [8] 1 chủ sở hữu đang hoạt động · 0 chờ kích hoạt       [Tạo lại link kích hoạt]           │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [9] Nhật ký nền tảng (thao tác của Super Admin trên tenant này)                              │
│   23/10 10:02  admin@spamkt.vn  Đổi gói Dùng thử → Chuỗi 5                                   │
│   01/10 08:15  admin@spamkt.vn  Tạo tenant                                                   │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

6. Hộp xác nhận nêu hệ quả (nhân viên bị đăng xuất; với Zalo/campaign theo Q-19). Đang tạm ngưng → nút "Kích hoạt lại".
7. Không gỡ được tên miền mặc định.
8. Chỉ số đếm, không danh sách nhân viên. "Tạo lại link" chỉ cho chủ sở hữu còn `invited` (chủ spa mất link trước khi kích hoạt).
9. Từ `platform_audit_logs`; bản sao trong nhật ký của tenant theo Q-17.

## Đăng nhập Super Admin

Giống `login.md` bước 1 nhưng: tiêu đề "Quản trị nền tảng", ô email (không nhận SĐT), không có logo tenant, không có "Quên mật khẩu" (đặt lại bằng CLI); bước 2 là mã TOTP 6 số nếu Q-16 chọn (a).
