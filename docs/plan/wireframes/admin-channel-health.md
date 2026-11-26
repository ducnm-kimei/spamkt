# Super Admin: sức khỏe phiên Zalo toàn nền tảng

Mục đích: đội vận hành của nhà cung cấp phát hiện sớm sự cố gateway hoặc thay đổi giao thức Zalo (brief §3, §4) qua trạng thái phiên của mọi tài khoản Zalo trên mọi tenant. Vai trò: Super Admin. Story: US-ADM-07. Chạy trên `PLATFORM_HOST` (dev `admin.spa.localhost`), trang `/quan-tri/kenh-zalo`, cùng khung với `admin-tenants.md`. Desktop.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Admin`), `index.css` (`.admin-page`, `.admin-top`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.8; task S3-00e. Theo demo: đầu trang riêng (logo "spamkt · NỀN TẢNG", menu Tenant / Kênh Zalo), dải khóa "Super Admin không xem được khách hàng, tin nhắn hoặc nhân viên của tenant; không đăng nhập thay người dùng." trên mọi trang, thẻ số (chỉ số đếm đã đọc được), bảng có thẻ mobile, hộp thoại/sheet theo `app-shell.md`. **Không lấy** (`ui-demo-gap.md` C-10): đổi gói/tạm ngưng ngay trong bảng không xác nhận, tên cơ sở trong danh sách sức khỏe, biểu đồ "Tăng trưởng cơ sở", link về trang đăng nhập spa.

Nguồn dữ liệu: bảng toàn hệ thống `platform_channel_health` (Q-25 (b), `erd.md` mục 8) + thư mục tenant (`tenants`: tên, slug; Q-14 (a)). **Không** có tên cơ sở, tên Zalo, Zalo ID, SĐT, phiên/cookie, nội dung hay số lượng tin, khách hàng. Super Admin **không** kết nối, quét QR lại hay gỡ tài khoản (chỉ Chủ sở hữu, `channel.connect`): trang không có nút thao tác nào. Xem trang không ghi audit (không chạm dữ liệu cá nhân).

## Tổng quan + danh sách theo tenant

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ spamkt · Quản trị nền tảng     Tenant   Kênh Zalo                  admin@spamkt.vn  [Thoát]  │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ Sức khỏe phiên Zalo                                         [1] Cập nhật lúc 09:42 [Làm mới] │
├───────────┬───────────┬───────────┬───────────┬───────────┬───────────┬──────────┬───────────┤
│ [2] Đã    │ Đang      │ Cần quét  │ Mất kết   │ Bị ngắt   │ Đã dừng   │ Rớt 24h  │ Chưa xác  │
│ kết nối   │ kết nối   │ QR        │ nối       │           │           │          │ nhận [3]  │
│ 212       │ 3         │ 9         │ 4         │ 2         │ 1         │ 37       │ 5         │
├───────────┴───────────┴───────────┴───────────┴───────────┴───────────┴──────────┴───────────┤
│ [4] Tìm tên/slug tenant [            ]   Trạng thái: Có tài khoản không ổn ▾                 │
├──────────────────────┬─────────┬──────────────────────────────┬───────────┬──────────────────┤
│ Tenant               │ Tài     │ [5] Theo trạng thái          │ Rớt 24h   │ [6] Nhận cuối    │
│                      │ khoản   │                              │           │ mới nhất / cũ    │
│                      │         │                              │           │ nhất             │
├──────────────────────┼─────────┼──────────────────────────────┼───────────┼──────────────────┤
│ Spa Hoa Mai          │ 3       │ ● 2  ⚠ Bị ngắt 1             │ 4         │ 09:41 / 08:55    │
│ hoamai               │         │                              │           │                  │
│ Bella Spa ⊘          │ 6       │ ● 5  ◌ Mất kết nối 1         │ 9         │ 09:40 / 09:02    │
│ bella                │         │                              │           │                  │
│ Thẩm mỹ Ngọc Anh     │ 1       │ ◐ Chưa xác nhận 1            │ 0         │ 09:12 / 09:12    │
│ ngocanh              │         │                              │           │                  │
├──────────────────────┴─────────┴──────────────────────────────┴───────────┴──────────────────┤
│                                                                            [Tải thêm]        │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Số liệu đọc từ `platform_channel_health`, đồng bộ cùng transaction với lần ghi trạng thái ở tenant (`erd.md` quyết định 15); "Nhận cuối" có thể trễ tới 60 giây. [Làm mới] đọc lại; không realtime ở S2.
2. Số tài khoản (`lifecycle = active`) theo từng trạng thái trong 6 trạng thái ADR 0001, nhãn như `channel-accounts.md` chú thích 2. Bấm một ô → lọc danh sách theo trạng thái đó.
3. "Rớt 24h" toàn nền tảng = tổng số lần rời `connected` trong 24 giờ trượt; "Chưa xác nhận" = `connected` nhưng dò sống có phản hồi cuối quá 3 phút. Hai chỉ số tăng đột ngột cùng lúc trên nhiều tenant là dấu hiệu sự cố gateway / giao thức Zalo.
4. Lọc ở server, phân trang cursor; mặc định "Có tài khoản không ổn" (bất kỳ tài khoản nào khác `connected`, hoặc chưa xác nhận). Tenant tạm ngưng hiện ⊘ (listener vẫn chạy, Q-19 (a)).
   S7-19: tenant pilot được tìm theo tên/slug, hệ thống không có cờ pilot. Chọn "Tất cả" để xem cả tenant đang khỏe.
5. Đếm theo trạng thái của tenant; không có tên cơ sở.
6. Lần nhận sự kiện cuối gần nhất / xa nhất trong các tài khoản của tenant (tài khoản "im" lâu bất thường dễ thấy).

Trạng thái rỗng: "Chưa có tài khoản Zalo nào trên nền tảng." Khi nền tảng có tài khoản nhưng danh sách rỗng do bộ lọc: "Không có tenant nào khớp bộ lọc. [Xem tất cả tenant]"; nút chuyển sang "Tất cả", giữ ô tìm (S7-19). Đã chọn "Tất cả" hoặc nền tảng chưa có tài khoản thì không có nút này. Lỗi tải: "Không tải được. [Thử lại]". Gọi trang/API từ host của tenant → 404.

## Chi tiết một tenant: từng tài khoản kênh

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ ← Kênh Zalo   Spa Hoa Mai (hoamai)   ● Hoạt động                          [Mở trang tenant]  │
│                                            Cập nhật lúc 09:42 26/11/26 [Làm mới]            │
│ [9] Cổng giai đoạn 4: trạng thái hiện tại + rớt 24h; không lưu lịch sử, không đếm campaign.   │
├────────────┬──────────────┬──────────────────────┬──────────┬──────────┬─────────┬───────────┤
│ [7] Mã TK  │ Trạng thái   │ Lý do                │ Nhận cuối│ Dò sống  │ Rớt 24h │ Đổi lúc   │
├────────────┼──────────────┼──────────────────────┼──────────┼──────────┼─────────┼───────────┤
│ …7f3a      │ ● Đã kết nối │ —                    │ 09:41    │ 09:41    │ 1       │ 07:12     │
│ …0c21      │ ⚠ Bị ngắt    │ Zalo Web mở (3000)   │ 08:55    │ 08:54    │ 3       │ 08:55     │
│ …e9b4      │ ● Đã kết nối │ —                    │ 09:40    │ 09:40    │ 0       │ Hôm qua   │
└────────────┴──────────────┴──────────────────────┴──────────┴──────────┴─────────┴───────────┘
  [8] Super Admin không kết nối, quét lại hay gỡ tài khoản. Liên hệ Chủ sở hữu của spa.
```

7. Mã tài khoản = 4 ký tự cuối của `channel_account_id` (bấm để sao chép đủ id khi cần điều tra log gateway); không có tên cơ sở hay tên Zalo. Lý do: nhãn + mã đóng (nếu có), cùng bảng mã như `channel-accounts.md` chú thích 4.
8. Dòng nhắc cố định thay cho nút thao tác (US-ADM-07). "Mở trang tenant" tới chi tiết tenant ở `admin-tenants.md`.
9. S7-19: "Cập nhật lúc" lấy `asOf`, hiển thị ngày và giờ Việt Nam; [Làm mới] đọc lại toàn bộ các trang đã tải. Mốc và dòng giới hạn vẫn có khi tenant chưa có tài khoản; 404 không hiện. Làm mới lỗi giữ bảng/mốc cũ và báo "Không tải được." Dòng giới hạn là đoạn văn ngay sau đầu trang: "Cổng giai đoạn 4: trang chỉ cho thấy trạng thái hiện tại và số lần rớt trong 24 giờ gần nhất, không lưu lịch sử và không đếm campaign. Số campaign tự tạm dừng xem ở trang Campaign của tenant. Kết luận cổng do chủ dự án xác nhận." Mẫu ghi nhận: `docs/plan/reports/s7-phase4-gate.md`.

## Ngoài phạm vi S2

Cảnh báo chủ động cho đội vận hành (email, ntfy, Grafana alert): giám sát Prometheus/Grafana (`architecture.md` §5). Biểu đồ lịch sử theo ngày: sau S2.
