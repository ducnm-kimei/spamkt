# Kênh Zalo: kết nối, QR, quét lại, gỡ, bảng sức khỏe kết nối

Mục đích: Chủ sở hữu kết nối tài khoản Zalo cho từng cơ sở, quét QR lại khi phiên rớt, gỡ tài khoản; Chủ sở hữu và Quản lý theo dõi sức khỏe kết nối để phát hiện sớm cơ sở đang mất tin. Vai trò: Chủ sở hữu (`channel.connect` `all`, chỉ role này, không cấp được), Quản lý (`channel.view` `branch`, Q-24 (a): chỉ xem, không có nút thao tác). Story: US-CH-01…07. Dữ liệu: `erd.md` mục 8. Trang: Cài đặt → Kênh Zalo. Desktop là chính; mobile dùng được để quét lại nhanh (≤ 400 px).

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Settings`, tab "Kết nối Zalo", hộp QR); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.3; task S3-00d. Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Theo demo: trang là tab "Kết nối Zalo" của Cài đặt (route `/cai-dat/kenh-zalo` giữ nguyên, tab chỉ hiện theo quyền); dải "Chỉ Chủ sở hữu được kết nối và quét lại QR Zalo. Mỗi cơ sở có một tài khoản."; **mỗi cơ sở một thẻ** (lưới 3/2/1 cột) gộp danh sách và sức khỏe (khung "Desktop theo demo" ngay dưới); hộp QR có đếm ngược. **Giữ của sản phẩm:** 6 trạng thái + nhãn của ADR 0001, nút "Gỡ", Quản lý chỉ xem, lời nhắc vận hành, số liệu sức khỏe. **Không lấy:** ba dòng hạn mức viết cứng của demo (C-11; chỉ hiện khi server trả giá trị cấu hình). Khung bảng bên dưới là danh mục dữ liệu mỗi thẻ phải có.

## Desktop theo demo: thẻ theo cơ sở (Chủ sở hữu)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Cài đặt  [Thông tin spa] [Cơ sở] [ Kết nối Zalo ] [Thông báo] [Giao diện] [Tin mẫu…]         │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ ⓘ Chỉ Chủ sở hữu được kết nối và quét lại QR Zalo. Mỗi cơ sở có một tài khoản.               │
│ ⓘ Lưu ý vận hành: không mở Zalo Web bằng tài khoản đã kết nối…                 [Chi tiết]    │
├──────────────────────────────┬──────────────────────────────┬────────────────────────────────┤
│ [Z]          ● Đã kết nối    │ [Z]          ⚠ Bị ngắt       │ [Z]           ○ Chưa kết nối   │
│ Q.1 – Lê Lợi                 │ Q.3 – Võ Văn Tần             │ Thủ Đức                        │
│ Zalo: Spa Hoa Mai Q1         │ Zalo: Spa Hoa Mai Q3         │ Zalo: —                        │
│ Nhận cuối     09:41          │ Nhận cuối     08:55          │                                │
│ Dò sống cuối  09:41          │ Dò sống cuối  08:54          │                                │
│ Rớt 24h       1              │ Rớt 24h       3              │                                │
│ Lý do  Mất kết nối mạng      │ Lý do  Zalo Web mở nơi khác  │                                │
│ [Quét QR lại]          [Gỡ]  │ [Quét QR lại]          [Gỡ]  │ [Kết nối bằng QR]              │
└──────────────────────────────┴──────────────────────────────┴────────────────────────────────┘
```

Thẻ: dấu Zalo, badge trạng thái (`success` khi `connected`, `warning` khi cần quét lại / mất kết nối / bị ngắt, xám khi chưa kết nối), cơ sở, tài khoản Zalo, số liệu sức khỏe (chú thích 4, 5), nút theo quyền (chú thích 3). Quản lý: cùng thẻ, không nút. Mobile: một cột, cùng nội dung (khung "Mobile" bên dưới).

## Dữ liệu từng thẻ: danh sách theo cơ sở + bảng sức khỏe (Chủ sở hữu)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ Cài đặt  [Thông tin spa] [Cơ sở] [ Kết nối Zalo ] [Thông báo] [Giao diện] [Tin mẫu…]         │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [1] Lưu ý vận hành: không mở Zalo Web bằng tài khoản đã kết nối (phiên sẽ bị ngắt). Zalo PC  │
│ và app Zalo trên điện thoại vẫn dùng bình thường.                                            │
│ Lịch sử chat chỉ có từ lúc kết nối.                                                [Chi tiết]│
├──────────────────┬───────────────────┬────────────────────────┬──────────────────────────────┤
│ Cơ sở            │ Tài khoản Zalo    │ [2] Trạng thái         │ [3]                          │
├──────────────────┼───────────────────┼────────────────────────┼──────────────────────────────┤
│ Q.1 – Lê Lợi     │ Spa Hoa Mai Q1    │ ● Đã kết nối           │ [Quét QR lại] [Gỡ]           │
│ Q.3 – Võ Văn Tần │ Spa Hoa Mai Q3    │ ⚠ Bị ngắt (Zalo Web    │ [Quét QR lại] [Gỡ]           │
│                  │                   │   mở ở nơi khác)       │                              │
│ Thủ Đức          │ —                 │ ○ Chưa kết nối         │ [Kết nối]                    │
├──────────────────┴───────────────────┴────────────────────────┴──────────────────────────────┤
│ [4] Sức khỏe kết nối                                     Cập nhật tự động · 09:42            │
├──────────────┬──────────────┬────────────┬────────────┬──────────┬──────────────┬────────────┤
│ Cơ sở        │ Trạng thái   │ Nhận cuối  │ Dò sống    │ Rớt 24h  │ Lý do gần    │ Đổi lúc    │
│              │              │            │ cuối       │          │ nhất         │            │
├──────────────┼──────────────┼────────────┼────────────┼──────────┼──────────────┼────────────┤
│ Q.1 – Lê Lợi │ ● Đã kết nối │ 09:41      │ 09:41      │ 1        │ Mất kết nối  │ 07:12      │
│              │              │            │            │          │ mạng         │            │
│ Q.3 – VVT    │ ⚠ Bị ngắt    │ 08:55      │ 08:54      │ 3        │ Zalo Web mở  │ 08:55      │
│ Q.5 – NTMK   │ ◐ Chưa xác   │ 09:30      │ 09:36 [5]  │ 0        │ —            │ Hôm qua    │
│              │   nhận       │            │            │          │              │            │
└──────────────┴──────────────┴────────────┴────────────┴──────────┴──────────────┴────────────┘
```

1. Lời nhắc vận hành luôn hiện (US-CH-01). Q-08 đã trả lời (07/11): Zalo PC dùng song song được; [Chi tiết] mở `/cai-dat/kenh-zalo/huong-dan` (S2-20a).
2. Nhãn tiếng Việt cho 6 trạng thái (ADR 0001): `qr_required` "Cần quét QR", `connecting` "Đang kết nối", `connected` "Đã kết nối", `disconnected` "Mất kết nối, đang thử lại", `taken_over` "Bị ngắt (Zalo Web mở ở nơi khác)", `blocked` "Đã dừng, cần quét lại"; `removed` không có dòng (cơ sở hiện "Chưa kết nối"). Đổi trạng thái → tự cập nhật qua realtime (`channel_account.status_changed`), không tải lại trang.
3. Nút chỉ hiện với Chủ sở hữu. [Kết nối] khi cơ sở chưa đủ số tài khoản cho phép (mặc định 1); đủ rồi thì ẩn (server vẫn trả 409 `CHANNEL_ACCOUNT_LIMIT`). [Quét QR lại] ở mọi trạng thái (đang `connected` thì hỏi xác nhận, xem dưới).
4. Bảng sức khỏe (US-CH-06): một dòng mỗi tài khoản trong phạm vi. "Rớt 24h" = số lần rời "Đã kết nối" trong 24 giờ trượt. Lý do: mã máy → nhãn (`listener_closed` "Mất kết nối mạng", `probe_timeout` "Không phản hồi dò sống", `restart_budget_exhausted` "Khởi động lại quá nhiều lần", `account_mismatch` "Quét bằng tài khoản Zalo khác", `unknown` "Không rõ"). Giờ hiển thị `Asia/Ho_Chi_Minh`. Không hiện SĐT, Zalo ID hay phiên.
5. "Chưa xác nhận kết nối": `connected` nhưng lần dò sống có phản hồi cuối quá 3 phút (socket có thể đã chết). Ô dò sống tô cảnh báo.

Trạng thái rỗng (tenant chưa có cơ sở nào kết nối): bảng sức khỏe hiện "Chưa có tài khoản Zalo nào. Kết nối Zalo cho cơ sở đầu tiên để nhận tin khách." Lỗi tải: "Không tải được. [Thử lại]".

## Kết nối: trước khi quét, mã QR, hết hạn, thành công

```
┌──────────────────────────────────────────────────┐   ┌──────────────────────────────────────┐
│ Kết nối Zalo cho cơ sở Thủ Đức              [✕]  │   │ Kết nối Zalo · Thủ Đức          [✕]  │
├──────────────────────────────────────────────────┤   ├──────────────────────────────────────┤
│ [6] Trước khi quét:                              │   │          ┌──────────────┐            │
│ • Dùng tài khoản Zalo của cơ sở, không dùng Zalo │   │          │ ▓▓  ▓ ▓▓ ▓▓  │            │
│   cá nhân của nhân viên.                         │   │          │ ▓ ▓▓  ▓  ▓ ▓ │ [7]        │
│ • Lịch sử chat chỉ có từ lúc kết nối.            │   │          │ ▓▓ ▓ ▓▓▓  ▓▓ │            │
│ • Không mở Zalo Web bằng tài khoản này (Zalo PC  │   │          └──────────────┘            │
│   và điện thoại dùng bình thường).               │   │ Mở Zalo trên điện thoại → biểu tượng │
│                         [Hủy]  [Hiện mã QR]      │   │ QR → quét mã này rồi xác nhận.       │
└──────────────────────────────────────────────────┘   │ Mã chỉ dùng được trong ít phút.      │
                                                       ├──────────────────────────────────────┤
                                                       │ [8] ◐ Đang chờ quét…                 │
                                                       └──────────────────────────────────────┘
┌──────────────────────────────────────┐   ┌──────────────────────────────────────┐
│ [9] Mã QR đã hết hạn                 │   │ [10] ● Đã kết nối                    │
│        [Tạo mã mới]                  │   │ Tài khoản: Spa Hoa Mai Thủ Đức       │
└──────────────────────────────────────┘   │ Tin khách nhắn từ bây giờ sẽ về      │
                                           │ hộp chat.                  [Xong]    │
                                           └──────────────────────────────────────┘
```

6. Bước nhắc trước khi quét (US-CH-01): bấm "Hiện mã QR" mới tạo tài khoản kênh (`POST /api/channel-accounts`, trạng thái `qr_required`, audit `channel.connected`).
7. Mã QR lấy từ `GET /api/channel-accounts/:id/qr` (`Cache-Control: no-store`, kho tạm Redis có TTL); trong ≤ 10 giây. Không bao giờ lưu DB, ghi log hay giữ trong bộ nhớ đệm của trình duyệt sau khi đóng hộp thoại. Phiên Zalo sau khi quét được gateway mã hóa vào `session_enc` (US-CH-02); giao diện không bao giờ thấy phiên.
8. Trạng thái cập nhật realtime: "Đang chờ quét…" → "Đang kết nối…" (`connecting`) → thành công.
9. Hết hạn: mã cũ không còn lấy được qua API; [Tạo mã mới] xin mã mới cho cùng tài khoản kênh.
10. Hiện tên Zalo của tài khoản (`display_name`). Lỗi chung: "Không kết nối được. [Thử lại]" theo `code`.

## Quét QR lại

```
┌──────────────────────────────────────────────────┐
│ Quét QR lại cho Q.1 – Lê Lợi?               [✕]  │
├──────────────────────────────────────────────────┤
│ [11] Tài khoản đang kết nối. Phiên hiện tại sẽ   │
│ bị ngắt; tin khách vẫn được lấy bù sau khi quét. │
│ Phải quét bằng đúng tài khoản Spa Hoa Mai Q1.    │
│                       [Hủy]  [Ngắt và quét lại]  │
└──────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────┐
│ [12] ⚠ Bạn vừa quét bằng tài khoản Zalo khác.    │
│ Để đổi sang tài khoản khác: gỡ tài khoản cũ rồi  │
│ kết nối mới.        [Quét lại]  [Gỡ tài khoản]   │
└──────────────────────────────────────────────────┘
```

11. Hộp xác nhận chỉ khi đang `connected` (US-CH-04); trạng thái khác vào thẳng màn QR như kết nối. Audit `channel.rescanned`.
12. Quét bằng Zalo khác `self_uid` đã lưu: hệ thống không gắn (`CHANNEL_ACCOUNT_MISMATCH` / lý do `account_mismatch`), giữ chờ QR (tránh trộn hội thoại của hai Zalo, Q-07).

## Gỡ tài khoản

```
┌──────────────────────────────────────────────────┐
│ Gỡ Zalo khỏi cơ sở Q.3 – Võ Văn Tần?        [✕]  │
├──────────────────────────────────────────────────┤
│ [13] • Ngừng nhận tin mới từ tài khoản này.      │
│ • Hội thoại và tin cũ vẫn giữ, xem được, nhưng   │
│   không gửi được nữa.                            │
│ • Tin đang chờ gửi sẽ bị hủy.                    │
│ Gõ tên cơ sở để xác nhận:                        │
│ [Q.3 – Võ Văn Tần              ]                 │
│                           [Hủy]  [Gỡ tài khoản]  │
└──────────────────────────────────────────────────┘
```

13. Nút "Gỡ tài khoản" chỉ bật khi gõ đúng tên cơ sở (US-CH-05). Sau khi gỡ: dòng cơ sở về "Chưa kết nối", kết nối được tài khoản mới. Audit `channel.removed`.

## Thanh cảnh báo toàn app (Chủ sở hữu)

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ [14] ⚠ Zalo cơ sở Q.3 – Võ Văn Tần bị ngắt (Zalo Web mở ở nơi khác).  [Mở Kênh Zalo]  [✕]    │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

14. US-CH-07: hiện ≤ 5 giây khi tài khoản chuyển `qr_required`, `taken_over`, `blocked` hoặc `disconnected` quá 5 phút; ở mọi trang của app, chỉ với Chủ sở hữu. [✕] ẩn tới lần đổi trạng thái kế tiếp. Nhân viên có `chat.view` chỉ thấy banner ngắn trong hộp chat (`inbox.md` chú thích 2). Web Push khi không mở app: S3.

## Mobile (≤ 40 ký tự)

```
┌──────────────────────────────────────┐
│ ← Cài đặt · Kết nối Zalo             │
├──────────────────────────────────────┤
│ Q.1 – Lê Lợi                         │
│ ● Đã kết nối · Spa Hoa Mai Q1        │
│ Nhận cuối 09:41 · Rớt 24h: 1         │
│ [Quét QR lại]               [Gỡ]     │
├──────────────────────────────────────┤
│ Q.3 – Võ Văn Tần                     │
│ ⚠ Bị ngắt (Zalo Web mở nơi khác)     │
│ Nhận cuối 08:55 · Rớt 24h: 3         │
│ [Quét QR lại]               [Gỡ]     │
├──────────────────────────────────────┤
│ Thủ Đức                              │
│ ○ Chưa kết nối          [Kết nối]    │
└──────────────────────────────────────┘
```

Mobile gộp danh sách và bảng sức khỏe thành thẻ theo cơ sở. Quét QR trên chính điện thoại đang mở Zalo không được: màn QR nhắc "Mở trang này trên máy tính hoặc thiết bị khác để quét".

## Biến thể theo quyền

| Người dùng | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu (`channel.connect` `all`, `channel.view` `all`) | mọi cơ sở, danh sách + bảng sức khỏe + thanh cảnh báo | kết nối, quét lại, gỡ |
| Quản lý (`channel.view` `branch`) | chỉ cơ sở được gán, bảng sức khỏe (không phần danh sách có nút) | không có nút; gọi API thao tác → 403 |
| Role khác (không `channel.view`) | không có mục menu; mở URL → 403 "Bạn không có quyền xem trang này" | — |
| Custom role | không bao giờ có `channel.connect` (không cấp được); có thể có `channel.view` nếu người tạo có | chỉ xem |

## S15: danh sách Zalo theo cơ sở (Chủ sở hữu)

Nguồn: (ADR 0003; story US-CH-08, US-CH-09, US-CH-10; task S15-03, S15-11). Câu "Mỗi cơ sở có một tài khoản." trong dải đầu trang và khung "Desktop theo demo" ở trên đúng tới S15-11; từ S15-11 trang hiện thẻ theo từng Zalo như dưới đây.

```
┌──────────────────────────────────────────────────────────────────────────────────┐
│ Cài đặt  [Thông tin spa] [Cơ sở] [ Kết nối Zalo ] [Thông báo] [Giao diện]        │
├──────────────────────────────────────────────────────────────────────────────────┤
│ ⓘ Chủ sở hữu chọn Zalo cho từng cơ sở; nhiều cơ sở dùng chung được một Zalo. [1] │
│ ⓘ Phải cho phép nhận tin nhắn từ người lạ trong cài đặt Zalo, nếu không          │
│   khách mới nhắn sẽ không vào hộp chat.                                     [2]  │
├──────────────────────────────────────────────────────────────────────────────────┤
│ Danh sách Zalo theo cơ sở                                                   [3]  │
│ Cơ sở              Spa Hoa Mai Q1   Spa Hoa Mai Q3   Mặc định             [4]    │
│ Q.1 – Lê Lợi        [x]              [x]             (•) Q1   ( ) Q3             │
│ Q.3 – Võ Văn Tần    [x]              [x]             ( ) Q1   (•) Q3             │
│ Thủ Đức             [ ]              [x]                      (•) Q3             │
│                                                                     [Lưu]        │
└──────────────────────────────────────────────────────────────────────────────────┘
┌────────────────────────────────────────┬────────────────────────────────────────┐
│ [Z]          ● Đã kết nối              │ [Z]          ● Đã kết nối              │
│ Zalo: Spa Hoa Mai Q1                   │ Zalo: Spa Hoa Mai Q3                   │
│ Dùng ở: Q.1, Q.3          [5]          │ Dùng ở: Q.1, Q.3, Thủ Đức              │
│ ⓘ Cho phép tin từ người lạ             │ ⓘ Cho phép tin từ người lạ             │
│ [Quét QR lại]          [Gỡ]            │ [Quét QR lại]          [Gỡ]            │
└────────────────────────────────────────┴────────────────────────────────────────┘
```

1. Dải đầu trang thay câu "Mỗi cơ sở có một tài khoản." (A15).
2. Lời nhắc người lạ (US-CH-10) ở đầu trang, trong hộp QR khi kết nối/quét lại và trên mỗi thẻ; chỉ là chữ, không gọi Zalo.
3. Bảng cơ sở × Zalo: cột là các Zalo `active` của spa, ô tick = cơ sở được dùng Zalo đó; chỉ `channel.connect` `all` sửa (M9). Bỏ tick ô cuối cùng của một Zalo → "Zalo phải thuộc ít nhất một cơ sở." (409 `CHANNEL_ACCOUNT_NEEDS_BRANCH`).
4. "Mặc định": mỗi hàng một radio, chỉ bật ở Zalo đã tick trong hàng (sai → 422). Lưu ghi audit `channel_account.branches_changed`; nhân viên của cơ sở bị bỏ khỏi danh sách mất hội thoại của Zalo đó từ request kế tiếp (M4, M5).
5. Mỗi Zalo một thẻ, "Dùng ở:" liệt kê cơ sở. Quét cùng một Zalo ở cơ sở khác bị từ chối: "Zalo này đã được kết nối. Hãy thêm cơ sở vào danh sách ở bảng trên." (M2).

### Biến thể theo quyền

| Role | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu (`channel.connect` `all`) | mọi Zalo, bảng cơ sở × Zalo, lời nhắc | sửa danh sách và Zalo mặc định, kết nối, quét QR lại, gỡ |
| Quản lý (`channel.connect` `branch`, role hệ thống) | Zalo thuộc danh sách các cơ sở được gán; bảng cơ sở × Zalo chỉ đọc (không ô tick, không nút Lưu) | "Kết nối bằng QR" cho cơ sở mình, "Quét QR lại"; nút "Gỡ" ẩn với Zalo dùng chung (API → 403); sửa danh sách → 403 |
| Sale | không có mục menu; mở URL → 403 "Bạn không có quyền xem trang này" | không |
