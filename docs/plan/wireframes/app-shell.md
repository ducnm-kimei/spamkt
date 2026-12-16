# Khung app: sidebar, topbar, điều hướng dưới, bottom sheet

Mục đích: khung chung của mọi màn sau đăng nhập trên host của spa (PC và PWA điện thoại). Vai trò: mọi nhân viên; mục menu hiện theo quyền trong `/api/me` (chỉ hiển thị, API vẫn kiểm; bất biến 2). Story: US-TEN (đăng nhập, chọn cơ sở), US-CH-07 (thanh cảnh báo Zalo). **Chuẩn hình ảnh:** `docs/design/demo/src/main.tsx` (`menu`, `Layout`), `docs/design/demo/src/index.css` (`.sidebar`, `.topbar`, `.mobile-nav`, `.modal`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 3, 4. Task: S3-00b. Wireframe màn khác chỉ vẽ **vùng nội dung** bên phải sidebar, dưới topbar.
Khối thương hiệu + chọn cơ sở (S21-03): xem [sidebar-brand.md](sidebar-brand.md).

## PC (≥ 761 px; sidebar 236 px, 212 px khi 761–1350 px)

```
┌───────────────────────┬──────────────────────────────────────────────────────────────────────┐
│ [1] ✿ spamkt          │ [6] ⌕ Tìm khách hàng, lịch hẹn, hội thoại…  ⌘K    ◐  [Chuông•] (LA)  │
│     SPA MARKETING     ├──────────────────────────────────────────────────────────────────────┤
│ ┌───────────────────┐ │ [7] ⚠ Zalo cơ sở Q.3 đang mất kết nối.              [Mở Kết nối Zalo]│
│ │[H] Spa Hoa Mai    │ ├──────────────────────────────────────────────────────────────────────┤
│ │ [2] Tất cả cơ sở ▾│ │ [8] KẾT NỐI VÀ CHĂM SÓC                                              │
│ └───────────────────┘ │ Hộp chat Zalo  [3 chưa đọc]                          [Hành động]     │
│ KHÔNG GIAN LÀM VIỆC   │                                                                      │
│ [3] Tổng quan         │                                                                      │
│ ● Hộp chat Zalo   (3) │                 (vùng nội dung của từng màn)                         │
│   Khách hàng          │                                                                      │
│   Lịch hẹn        (2) │                                                                      │
│   Lịch làm việc       │                                                                      │
│ ───────────────────── │                                                                      │
│ [4] Campaign chăm sóc │                                                                      │
│   Nhân viên & quyền   │                                                                      │
│   Báo cáo             │                                                                      │
│   Nhật ký hoạt động   │                                                                      │
│   Cài đặt             │                                                                      │
│                       │                                                                      │
│ ───────────────────── │ ──────────────────────────────────────────────────────────────────── │
│ [5] (LA) Lan Anh    ⏻ │ Spa Hoa Mai                          Được chăm chút bởi spamkt       │
│      Chủ sở hữu       │                                                                      │
└───────────────────────┴──────────────────────────────────────────────────────────────────────┘
```

1. Logo chữ "spamkt" + "SPA MARKETING" (icon hoa của demo); bấm về `/`.
2. Thẻ cơ sở: chữ lồng + tên spa (tenant), chọn cơ sở (chỉ là bộ lọc, `permissions.md` §4.2; "Tất cả cơ sở" chỉ khi phạm vi cho phép; ẩn khi chỉ có một cơ sở như hiện tại).
3. Menu theo thứ tự demo, icon `lucide-react`, mục đang mở nền `brand-soft` chữ `brand`. Số trên mục: tin chưa đọc **của tôi trong phạm vi** (nền `brand`); “Cần xử lý” trên Lịch hẹn (nền `warning-soft`, từ S5) gồm số lịch chờ duyệt và bị ảnh hưởng trong phạm vi `appointment.approve`, tính ở server.
4. Vạch ngăn trước nhóm quản lý. Bảng mục/quyền/sprint ở dưới; mục của module chưa có thì không hiện.
5. Nút hồ sơ: avatar, tên, tên vai trò ở cơ sở đang chọn; bấm mở menu "Tài khoản của tôi" (`/tai-khoan`), "Đăng xuất".
6. Topbar dính, cao 76 px: ô tìm toàn cục (Q-34: chưa có câu trả lời thì không hiện), công tắc sáng/tối (◐: Sáng → Tối → Theo hệ thống), chuông (chấm khi có thông báo chưa đọc; nội dung S3-17a), avatar.
7. Thanh cảnh báo Zalo (US-CH-07) dưới topbar, kiểu `Notice` warning; hành vi và người thấy như `channel-accounts.md` chú thích 14.
8. Đầu trang chuẩn (`PageHeading`): nhãn chữ hoa nhỏ màu brand, h1 (+ badge số), mô tả ngắn, nút chính bên phải. Nội dung rộng tối đa 1720 px, lề 32/34 px.

## Mobile (≤ 760 px, ≤ 40 ký tự)

```
+--------------------------------------+
| [9] Logo · Tìm · Chuông |
+--------------------------------------+
| Kết nối và chăm sóc |
| Hộp chat Zalo (3) |
| |
| Vùng nội dung |
| |
+--------------------------------------+
| [10] Chat | Khách | Lịch | Thêm |
+--------------------------------------+
```

9. Topbar 65 px, chừa `env(safe-area-inset-top)`; tìm kiếm thu thành icon (theo Q-34).
10. Thanh điều hướng dưới cố định, chừa `env(safe-area-inset-bottom)`, vùng bấm ≥ 44 px: "Chat" (chấm khi có tin chưa đọc), "Khách" (từ S3-18), "Lịch" (từ S4; mở "Lịch của tôi" tại `/lich-cua-toi`, S5), "Thêm". S8: "Sản phẩm & kho" nằm trong "Thêm" theo quyền, không thêm nút dưới; xem `inventory.md`.

## "Thêm" và hộp thoại trên mobile: bottom sheet

```
+--------------------------------------+
| Kéo xuống · X |
| Không gian làm việc |
| Tổng quan |
| Hộp chat Zalo (3) |
| Khách hàng |
| Lịch hẹn (2) |
| Lịch làm việc |
| Lịch của tôi |
| Mọi mục được phép |
| Cơ sở [Tất cả cơ sở v] |
| Tài khoản của tôi |
| [Đăng xuất] |
+--------------------------------------+
```

Mọi hộp thoại (`Dialog`) dưới 760 px thành sheet: bo trên 20 px, thanh kéo, cao tối đa 92 dvh, nút hành động dính đáy, chừa safe-area dưới; bẫy focus, Esc/✕ đóng, trả focus về nút mở. PC: hộp giữa màn bo 18 px.

## Mục menu

| Mục | Route | Hiện khi | Có từ |
| --- | --- | --- | --- |
| Tổng quan | `/` | Có quyền xem ít nhất một thẻ; từng thẻ ẩn nếu thiếu quyền | S5 |
| Hộp chat Zalo | `/hop-chat` | `chat.view` | S2 |
| Khách hàng | `/khach-hang` | `customer.view` | S3-18 |
| Lịch hẹn | `/lich-hen` | `appointment.view` | S4 |
| Lịch làm việc | `/lich-lam-viec` | `shift.view` | S5 |
| Campaign chăm sóc | `/campaign` | `campaign.create` hoặc `campaign.approve`, và gói có `campaign` | S6 |
| Sản phẩm & kho | `/kho` | Gói có `inventory` và ít nhất một trong `inventory.view`, `inventory.manage`, `inventory.consume`; chỉ `consume` (KTV) thì ẩn menu, chỉ nút "Xuất vật tư" ở lịch hẹn | S8 |
| Nhân viên & quyền | `/nhan-vien` (tab), `/vai-tro` (tab) | `user.manage` hoặc `role.manage` | S1 |
| Báo cáo | `/bao-cao` | `report.view` | S5 |
| Nhật ký hoạt động | `/cai-dat/nhat-ky` | `audit.view` | S1 |
| Cài đặt | `/cai-dat` (tab) | luôn (tab cá nhân "Giao diện", "Thông báo"); tab "Thông tin spa", "Cơ sở" theo `tenant.settings`, "Kết nối Zalo" theo `channel.view` | S1–S3 |

Mục Campaign (S6) ẩn khỏi menu khi gói của tenant không có `campaign`; gọi thẳng `/campaign` hoặc API thì server trả 403 `CAMPAIGN_DISABLED` (màn hình báo "Gói hiện tại chưa có Campaign").


Tên mục theo Q-31 (đề xuất chữ của demo). Tổng quan rút gọn theo Q-29 (a); Báo cáo theo Q-30 (a). Thẻ và menu chỉ hiện khi có quyền, server lọc theo phạm vi. Số “Cần xử lý” trên mục Lịch hẹn chỉ dành cho `appointment.approve` và được tính trong phạm vi lịch xem được (US-BKG-21). Trên mobile, mục dưới “Lịch” mở “Lịch của tôi”; “Lịch hẹn” và “Lịch làm việc” vẫn có trong “Thêm” theo quyền. Từ S8, "Sản phẩm & kho" nằm ngay dưới "Campaign chăm sóc" trong nhóm quản lý theo bảng menu.

## Trạng thái

- Đang tải phiên / `/api/me`: khung xương sidebar + vùng nội dung (không nháy menu sai quyền).
- Đổi route: khung xương nội dung (dòng tiêu đề + 3 thẻ).
- Không kết nối được máy chủ / lỗi tải hồ sơ: trang thông báo hiện có (`app-shell.tsx` `Notice`), kiểu thẻ demo.
- Mất realtime: dải "Đang kết nối lại…" dưới topbar (`inbox.md`).
