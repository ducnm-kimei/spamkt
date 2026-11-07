# Hộp chat Zalo: danh sách, hội thoại, ô soạn

Mục đích: một hộp thư hợp nhất các tài khoản Zalo trong phạm vi của nhân viên; đọc, trả lời khách, theo dõi trạng thái tin gửi. Vai trò: mọi role có `chat.view` (Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ `all`, Sale/KTV `assigned`); tab "Chưa phân công" theo `chat.queue` (P-03 (a)). Story: US-INB-02…08, US-CH-07 (banner). Dữ liệu: `erd.md` mục 9, 10; phạm vi: `erd.md` quyết định 11. Mobile-first (sale trả lời trên điện thoại), desktop ba cột.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Chat.tsx` (+ `index.css` `.chat-shell`, `.conversation`, `.bubble`, `.composer`, `.customer-panel`); đối chiếu `docs/plan/reports/ui-demo-gap.md` mục 5.2; task S3-00c (phần S2), S3-17 (phần S3). Khung app (sidebar trái, topbar, thanh điều hướng dưới trên mobile): `app-shell.md`; khung ASCII dưới đây chỉ vẽ vùng nội dung. Theo demo: khung bo 14 px, lưới `290 | 1fr | 244` (≥ 1600 px `320 | 1fr | 280`; 761–1350 px `255 | 1fr | 215`; 761–1100 px hai cột, panel thành sheet; ≤ 760 px một cột); dòng hội thoại có avatar chữ cái, tiền tố "Bạn: ", đang chọn nền `brand-soft` + vạch trái; chưa chọn hội thoại: màn chào "Mỗi lời hỏi thăm đều có ý nghĩa."; tin khách bo `2 14 14 14` nền `surface-raised`, tin spa bo `14 2 14 14` nền `brand-soft`, ghi chú nội bộ căn giữa nền `warning-soft`; ô soạn trong khung bo, nút gửi icon, dòng phụ "Tin nhắn được gửi qua hàng đợi có giới hạn tốc độ."; panel khách căn giữa (avatar, tên, SĐT che, nhãn, "Xem hồ sơ khách hàng", Người phụ trách, Ghi chú khách). **Giữ của sản phẩm** (khác demo): tab theo quyền (chú thích 3; tên "Chưa phân công"/"Chưa gán" theo Q-31), 4 trạng thái hội thoại thay "Đã đóng/mở", nút "Xong", 4 trạng thái tin gửi (không "Đã xem", Q-33), không dải hạn mức viết cứng.

Phạm vi S2: xem, gửi văn bản, đánh dấu "Xong", trạng thái tin. **Không có nút "Nhận"** (chủ dự án, 02/11): từ S3 sale nhắn trả lời đầu tiên được tự gán làm người phụ trách, Quản lý (`chat.assign`) đổi người phụ trách. Ghi chú nội bộ, chỉ định, SLA, quick reply, gửi ảnh/tệp, nút "Gửi link đặt lịch": S3–S4 (chỗ để sẵn ghi ở chú thích).

## Desktop: ba cột

```
┌──────────────────────────────────────────────────────────────────────────────────────────────┐
│ KẾT NỐI VÀ CHĂM SÓC · Hộp chat Zalo [3 chưa đọc]      [1] Cơ sở: thẻ ở sidebar               │
├──────────────────────────────────────────────────────────────────────────────────────────────┤
│ [2] ⚠ Zalo cơ sở Q.3 đang mất kết nối. Tin mới của cơ sở này sẽ về khi kết nối lại.          │
├──────────────────────────────┬─────────────────────────────────────────┬─────────────────────┤
│ [3] Của tôi · Chưa phân công │ [8] Chị Thu Hà · Q.1 · Zalo Q.1   [Xong]│ [14] Khách          │
│     (4) · Tất cả             │─────────────────────────────────────────│ Chị Thu Hà          │
│ [4] Tìm tên khách [        ] │ [9] Lịch sử chỉ có từ lúc kết nối Zalo  │ Tên Zalo: Thu Hà    │
│ Tài khoản ▾  Trạng thái ▾    │                 Thứ Hai 02/11           │ Cơ sở chính: Q.1    │
├──────────────────────────────┤ ┌─────────────────────────┐             │ Zalo nhận: Zalo Q.1 │
│ [5] ● Chị Thu Hà        9:41 │ │ Chị ơi còn lịch chiều   │             │                     │
│ Q.1 · Chị ơi còn lịch ch… (2)│ │ nay không ạ?       9:38 │             │ SĐT: 09xx xxx 123   │
│ ○ Mới                        │ └─────────────────────────┘             │ [15] Hồ sơ đầy đủ,  │
├──────────────────────────────┤ ┌─────────────────────────┐             │ lịch hẹn, ghi chú:  │
│ Anh Minh               9:20  │ │ [ảnh: đang tải…]   9:39 │             │ S3–S4               │
│ Q.3 · Dạ em cảm ơn           │ └─────────────────────────┘             │                     │
│ ◐ Chờ khách                  │          ┌──────────────────────────────┐                     │
├──────────────────────────────┤          │ Dạ còn 15h và 16h30 ạ        │                     │
│ [6] (Nhóm) Khách VIP    8:02 │          │ Lan · 9:40 · ✓ Đã gửi [10]   │                     │
│ Q.1 · Hằng: mai mở cửa…      │          └──────────────────────────────┘                     │
├──────────────────────────────┤          ┌──────────────────────────────┐                     │
│ 0912 xxx 678         Hôm qua │          │ Chị cho em xin tên nhé       │                     │
│ Q.1 · Tin nhắn đã bị thu hồi │          │ Gửi từ thiết bị khác · 9:41  │ [11]                │
│ ✓ Xong                       │          └──────────────────────────────┘                     │
├──────────────────────────────┤ ┌─────────────────────────┐             │                     │
│ [7] Tải thêm…                │ │ Tin nhắn đã bị thu hồi  │ [12]        │                     │
│                              │ └─────────────────────────┘             │                     │
│                              │─────────────────────────────────────────│                     │
│                              │ [13] Nhập tin nhắn… (Enter gửi,         │                     │
│                              │      Shift+Enter xuống dòng)    [Gửi]   │                     │
└──────────────────────────────┴─────────────────────────────────────────┴─────────────────────┘
```

1. Bộ chọn cơ sở toàn app (thẻ cơ sở ở sidebar, sheet "Thêm" trên mobile): chỉ là bộ lọc (`permissions.md` §4.2), không đổi quyền.
2. Banner kênh (US-CH-07): người có `chat.view` ở cơ sở đó thấy câu ngắn, không lý do kỹ thuật, không nút quản lý; Chủ sở hữu thấy thêm nút "Mở Kênh Zalo" (thanh cảnh báo ở `channel-accounts.md`). Hiện khi tài khoản ở `qr_required`, `taken_over`, `blocked`, hoặc `disconnected` quá 5 phút; tự ẩn qua realtime. Nguồn: `GET /api/channel-accounts/status` (chỉ `ok`/`degraded`).
3. Tab: "Của tôi" (phạm vi `assigned`; với `branch`/`all` là "Tất cả trong phạm vi"), "Chưa phân công (4)" chỉ hiện khi có `chat.queue` hoặc `chat.view` ở `branch`/`all` (chỉ hội thoại 1–1 chưa có người phụ trách của cơ sở được gán), "Tất cả" chỉ với `branch`/`all`. Số trong ngoặc tính ở server, chỉ trong phạm vi. Sale chỉ có `assigned` + `chat.queue` thấy "Của tôi" và "Chưa phân công".
4. Lọc ở server: tên khách, tài khoản Zalo, trạng thái (Mới, Đang xử lý, Chờ khách, Xong); cursor 30 dòng (US-INB-04).
5. Dòng hội thoại: tên khách (tên Zalo), cơ sở, đoạn đầu tin cuối ≤ 100 ký tự, giờ (`Asia/Ho_Chi_Minh`), số chưa đọc **của tôi** (trần "99+"), trạng thái. Tên là SĐT → che `0912 xxx 678` khi thiếu `customer.phone.full`. Đang mở: nền đậm.
6. Nhóm Zalo (Q-22 (b)): nhãn/biểu tượng nhóm, tên nhóm, tiền tố người gửi. Chỉ người có `chat.view` ở `branch`/`all` thấy; không vào tab "Chưa phân công", không có panel khách.
7. Virtual list, tải thêm theo cursor khi cuộn tới cuối.
8. Đầu hội thoại: tên khách, cơ sở, tài khoản Zalo nhận; nút "Xong" (cần `chat.send` trong phạm vi; US-INB-08). Chỗ để S3: người phụ trách + nút đổi (chỉ `chat.assign`).
9. Nhắc giới hạn của Zalo ở đầu lịch sử (US-INB-02). Cuộn lên tải 30 tin cũ hơn (cursor, virtual list, tối đa 50/lần).
10. Tin nhân viên gửi: tên người gửi, giờ, trạng thái: `⏳ Đang gửi` (optimistic, gồm cả "Đang chờ gửi" khi `rate_limited`/`not_connected`), `✓ Đã gửi`, `⚠ Lỗi · [Gửi lại]` (chỉ lỗi `retryable`), `? Không rõ kết quả · [Gửi lại]` (hộp xác nhận "Tin có thể đã tới khách. Gửi lại sẽ tạo tin mới"). Tin campaign: nhãn "Campaign" (S6).
11. Tin spa gõ trên điện thoại Zalo của cơ sở: nhãn "Gửi từ thiết bị khác" (`origin = other_device`). Tin gửi từ hệ thống không bao giờ mang nhãn này (ghép echo, `erd.md` quyết định 9).
12. Tin thu hồi: chữ cố định, không có nội dung gốc (Q-10). Loại chưa hỗ trợ: "Tin nhắn loại chưa hỗ trợ, xem trên điện thoại". Media: ô chờ "đang tải…" → ảnh thumbnail / trình phát voice/video / tệp có tên + dung lượng; lỗi: "Không tải được tệp". Mọi media qua URL ký sẵn ≤ 5 phút, không link CDN Zalo.
13. Ô soạn (US-INB-06): 1–4000 ký tự, đếm khi gần giới hạn; mỗi lần gửi một khóa idempotency mới (bấm hai lần → một tin). Ẩn hẳn khi không có `chat.send` cho hội thoại (thay bằng "Bạn chỉ có quyền xem hội thoại này"). Tài khoản đã gỡ: khóa ô soạn, "Zalo của cơ sở đã gỡ, không gửi được" (`CHANNEL_ACCOUNT_REMOVED`). Tài khoản mất kết nối: vẫn gửi được, tin chờ tới khi nối lại (gợi ý dưới ô soạn).
14. Panel khách S2 (US-INB-05): tên Zalo, cơ sở chính, tài khoản Zalo nhận; SĐT che theo quyền (chỉ khi có). Không có dữ liệu da/sức khỏe ở S2.
15. Chỗ để S3–S4: hồ sơ đầy đủ, lịch hẹn, ghi chú nội bộ, "Gửi link đặt lịch".

## Hội thoại trong tab "Chưa phân công" (Sale có `chat.queue`)

```
┌─────────────────────────────────────────┐
│ [16] Khách Zalo · Q.1 · Zalo Q.1        │
│ Chưa có người phụ trách                 │
│─────────────────────────────────────────│
│ ┌─────────────────────────┐             │
│ │ Cho mình hỏi giá gội    │             │
│ │ đầu dưỡng sinh?    9:50 │             │
│ └─────────────────────────┘             │
│─────────────────────────────────────────│
│ [17] Khách đang chờ phân công.          │
│ Quản lý cơ sở sẽ phân công khách này.   │
└─────────────────────────────────────────┘
```

16. Khách lạ (chưa có hồ sơ hoặc chưa có người phụ trách): không có nút "Nhận".
17. S2: Sale (`chat.send` `assigned`) chỉ xem hội thoại chưa phân công, chưa gửi được (khách chưa thuộc mình); Quản lý (`chat.send` `branch`) thấy ô soạn bình thường. S3 mở ô soạn cho người có `chat.queue`: gửi tin đầu tiên = tự gán (một người thắng, người sau vẫn gửi được nhưng không thành người phụ trách).

## Mobile: danh sách (≤ 40 ký tự)

```
┌──────────────────────────────────────┐
│ ✿ Hộp chat Zalo [3]     ◐ [Chuông•]  │
├──────────────────────────────────────┤
│ ⚠ Zalo Q.3 đang mất kết nối          │
├──────────────────────────────────────┤
│ Của tôi │ Chưa phân công (4)         │
│ Tìm khách [       ]  Trạng thái ▾    │
├──────────────────────────────────────┤
│ ● Chị Thu Hà                   9:41  │
│ Chị ơi còn lịch chiều…         (2)   │
├──────────────────────────────────────┤
│ Anh Minh                       9:20  │
│ Dạ em cảm ơn         ◐ Chờ khách     │
├──────────────────────────────────────┤
│ 0912 xxx 678                Hôm qua  │
│ Tin nhắn đã bị thu hồi    ✓ Xong     │
├──────────────────────────────────────┤
│ Chat•   Khách   Lịch   ⋯ Thêm        │
└──────────────────────────────────────┘
```

## Mobile: hội thoại

```
┌──────────────────────────────────────┐
│ ← Chị Thu Hà · Q.1        [Xong] [i] │
├──────────────────────────────────────┤
│ Lịch sử chỉ có từ lúc kết nối Zalo   │
│ ┌─────────────────────┐              │
│ │ Chị ơi còn lịch     │              │
│ │ chiều nay không ạ?  │              │
│ │               9:38  │              │
│ └─────────────────────┘              │
│         ┌──────────────────────────┐ │
│         │ Dạ còn 15h và 16h30 ạ    │ │
│         │ Lan · 9:40 · ✓ Đã gửi    │ │
│         └──────────────────────────┘ │
│         ┌──────────────────────────┐ │
│         │ Chị cho em xin tên nhé   │ │
│         │ Thiết bị khác · 9:41     │ │
│         └──────────────────────────┘ │
│         ┌──────────────────────────┐ │
│         │ Em gửi chị bảng giá      │ │
│         │ ⚠ Lỗi · [Gửi lại]        │ │
│         └──────────────────────────┘ │
├──────────────────────────────────────┤
│ [Nhập tin nhắn…              ] [➤]   │
└──────────────────────────────────────┘
```

Mobile: [i] mở panel khách dạng trang trượt; bàn phím mở thì ô soạn dính đáy; cuộn lên tải tin cũ.

## Trạng thái rỗng, đang tải, lỗi

- Đang tải danh sách / hội thoại: khung xương 6 dòng; tin cũ: vòng xoay nhỏ ở đỉnh.
- Danh sách rỗng: "Chưa có hội thoại nào. Tin khách nhắn vào Zalo của cơ sở sẽ hiện ở đây." Chủ sở hữu chưa kết nối Zalo nào: thêm nút "Kết nối Zalo" (tới `channel-accounts.md`).
- Tab "Chưa phân công" rỗng: "Không có khách nào đang chờ phân công."
- Mở id hội thoại ngoài phạm vi / đã đổi người phụ trách / tenant khác: trang "Không tìm thấy hội thoại" (404 cùng một thân lỗi, không tiết lộ tồn tại).
- Mất kết nối realtime (US-INB-07): dải xám trên cùng "Đang kết nối lại…"; nối lại xong tải bù danh sách và hội thoại đang mở theo cursor, ẩn dải.
- Lỗi tải: "Không tải được. [Thử lại]".

## Biến thể theo quyền

| Người dùng | Tab | Ô soạn | Ghi chú |
| --- | --- | --- | --- |
| Chủ sở hữu (`all`) | Tất cả, Chưa phân công | có | thấy nhóm Zalo; banner có nút "Mở Kênh Zalo" |
| Quản lý (`branch`) | Tất cả (cơ sở mình), Chưa phân công | có | thấy nhóm Zalo của cơ sở mình |
| Bác sỹ (`chat.view` `all`, `chat.send` `all`) | Tất cả, Chưa phân công | có | theo template `permissions.md` §2 |
| Sale (`assigned` + `chat.queue` `branch`) | Của tôi, Chưa phân công | chỉ hội thoại của khách mình (S2) | không thấy khách đã có người khác phụ trách, không thấy nhóm |
| KTV (`assigned`, không `chat.queue`) | Của tôi | khách mình | |
| Custom role chỉ `chat.view` | theo phạm vi | ẩn | "Bạn chỉ có quyền xem hội thoại này" |
| Thiếu `customer.phone.full` | — | — | tên/SĐT dạng che `09xx xxx 123` ở danh sách, đầu hội thoại, panel |
