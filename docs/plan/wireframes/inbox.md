# Hộp chat Zalo: danh sách, hội thoại, ô soạn

Mục đích: một hộp thư hợp nhất các tài khoản Zalo trong phạm vi của nhân viên; đọc, trả lời khách, theo dõi trạng thái tin gửi. Vai trò: mọi role có `chat.view` (Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ `all`, Sale/KTV `assigned`); tab "Chưa phân công" theo `chat.queue` (P-03 (a)). Story: US-INB-02…08, US-CH-07 (banner); S3: US-INB-09…17 (mục "S3" cuối file). Dữ liệu: `erd.md` mục 9, 10; phạm vi: `erd.md` quyết định 11. Mobile-first (sale trả lời trên điện thoại), desktop ba cột.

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
13. Ô soạn (US-INB-06): 1–4000 ký tự, đếm khi gần giới hạn; mỗi lần gửi một khóa idempotency mới (bấm hai lần → một tin). Ẩn hẳn khi không có `chat.send` cho hội thoại (thay bằng "Bạn chỉ có quyền xem hội thoại này"). Tài khoản đã gỡ: khóa ô soạn, "Zalo của cơ sở đã gỡ, không gửi được" (`CHANNEL_ACCOUNT_REMOVED`). Tài khoản cần kết nối lại (`qr_required`, `taken_over`, `blocked`; chủ dự án chốt 23/12/2026): không gửi được, có thông báo trên ô soạn, bấm Gửi/Gửi lại thì hiện giải thích, giữ nguyên chữ đang soạn, ghi chú nội bộ vẫn dùng được; server trả 409 `CHANNEL_ACCOUNT_DISCONNECTED`; người có `channel.connect` thấy nút "Mở Kênh Zalo". `disconnected` vì QR không được quét, bị từ chối hay phiên dừng hẳn cũng tính là cần kết nối lại. `disconnected`/`connecting` khác (tự nối lại): vẫn gửi được, tin chờ tới khi nối lại (gợi ý dưới ô soạn).
14. Panel khách S2 (US-INB-05): tên Zalo, cơ sở chính, tài khoản Zalo nhận; SĐT che theo quyền (chỉ khi có) (bỏ ở S15-11). Không có dữ liệu da/sức khỏe ở S2.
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

### Biến thể theo quyền (S24-03b)

| Người dùng | "Gửi mã app khách" | "Xem mã" |
| --- | --- | --- |
| Sale (`chat.send` + `customer.portal_invite`) | có | không bao giờ |
| Chủ sở hữu / Quản lý (+ `customer.portal_code_view`) | có | có |
| Thiếu `chat.send` hoặc `customer.portal_invite` | ẩn | ẩn |
| `canSend=false`, hội thoại nhóm, chưa có khách | ẩn | ẩn |
| Gói không có `customer_app` / tenant tắt app khách | ẩn | ẩn |

## S3: người phụ trách, hàng chờ, ghi chú nội bộ, tin mẫu, SLA, chuông

Story: US-INB-09…17, US-PUSH-07 (bấm thông báo). Quyền: `permissions.md` §7.1 mục 2b–2h. Dữ liệu: `erd.md` mục 9, 10, 12. Chuẩn hình ảnh: demo `Chat.tsx` (nút "Tin mẫu", "Nội bộ", lọc nhãn); task S3-17. Tên và SĐT dưới đây là dữ liệu giả.

### Desktop: hội thoại có người phụ trách, ghi chú, ô soạn

```
┌──────────────────────────────┬─────────────────────────────────────────┬─────────────────────┐
│ Của tôi · Chưa phân công (4) │ [21] Chị Thu Hà · Q.1 · Zalo Q.1  [Xong]│ [26] Khách          │
│ [18] Phụ trách ▾  Nhãn ▾     │ Phụ trách: Lan (Sale), Hoa (KTV) [Đổi]  │ (TH) Chị Thu Hà     │
│ [ ] Chưa đọc  [ ] Quá hạn    ├─────────────────────────────────────────┤ 09xx xxx 123        │
├──────────────────────────────┤ ┌───────────────────────┐               │ [VIP] [Trị mụn]     │
│ ● Chị Thu Hà            9:41 │ │ Chị ơi còn lịch chiều │               │ Hạng: VIP           │
│ Q.1 · Chị ơi còn lịch… (2)   │ │ nay không ạ?     9:38 │               │ Giai đoạn: Tư vấn   │
│ [19] Quá hạn trả lời · 22 ph │ └───────────────────────┘               │ [27] Người phụ trách│
├──────────────────────────────┤   ┌─────────────────────────────────┐   │ Sale: Lan     [Đổi] │
│ Anh Minh                9:20 │   │ [22] Ghi chú nội bộ · khách     │   │ KTV: Hoa            │
│ Q.3 · Bạn: Dạ em cảm ơn      │   │ không thấy · Lan 9:39           │   │ Ghi chú khách:      │
│ Mai (Sale) · ◐ Chờ khách     │   │ @Hương nhờ chị xếp phòng 15h    │   │ Ưu tiên buổi chiều  │
├──────────────────────────────┤   └─────────────────────────────────┘   │ [Mở hồ sơ →]        │
│ [20] Khách Zalo         9:05 │   ┌─────────────────────────────────┐   │ [28] Dữ liệu da và  │
│ Q.1 · Chưa phân công         │   │ Ghi chú đã xóa                  │   │ sức khỏe chỉ xem ở  │
│                              │   └─────────────────────────────────┘   │ hồ sơ khách.        │
│                              ├─────────────────────────────────────────┤                     │
│                              │ [23] Trả lời │ Nội bộ                   │                     │
│                              │ [24] @Hư                                │                     │
│                              │    ┌ Hương (Quản lý) ┐                  │                     │
│                              │    │ Hoa (KTV)       │                  │                     │
│                              │    └─────────────────┘                  │                     │
│                              │ [25] [Tin mẫu]                  [Gửi]   │                     │
└──────────────────────────────┴─────────────────────────────────────────┴─────────────────────┘
```

18. Lọc ở server (US-INB-17): "Phụ trách" (một nhân viên trong phạm vi của người xem, hoặc "Chưa phân công"), "Nhãn" (`customer_tag_defs`), "Chưa đọc" (của tôi), "Quá hạn"; kết hợp với tài khoản, trạng thái, tìm tên của S2; bộ đếm chỉ trong phạm vi.
19. Nhãn "Quá hạn trả lời" + số phút chờ (US-INB-14): `awaiting_reply_since` cũ hơn ngưỡng `inbox.slaMinutes` (mặc định 15 phút theo đề xuất Q-06, chưa chốt; null = tắt). Tính ở server, cập nhật realtime; hội thoại "Xong" và nhóm không có nhãn.
20. Dòng hội thoại hàng chờ trong "Tất cả" (người xem theo `branch`/`all`) mang chữ "Chưa phân công"; dòng đã có người phụ trách hiện tên + loại.
21. Đầu hội thoại (US-INB-10): chip người phụ trách theo loại (Sale, KTV, Bác sỹ), nhiều người được. Nút "Đổi" chỉ khi có `chat.assign` phủ cơ sở của hội thoại: hộp chọn chỉ gồm nhân viên `active` có gán ở cơ sở và sẽ xem được hội thoại (sai → 422 `ASSIGNEE_NOT_ELIGIBLE`). Chưa có Sale: "Chưa có người phụ trách".
22. Ghi chú nội bộ (US-INB-11): căn giữa, nền `warning-soft` (demo), nhãn "Ghi chú nội bộ · khách không thấy", tác giả, giờ; xen giữa các tin theo thời gian. Không sửa; tác giả thấy "Xóa" trong 15 phút, sau đó mọi người thấy "Ghi chú đã xóa" (không còn nội dung).
23. Ô soạn có hai chế độ "Trả lời | Nội bộ" (chỉ khi có `chat.send` trong phạm vi). "Nội bộ": nền `warning-soft`, nút "Gửi" đổi thành "Lưu ghi chú", không qua hàng đợi gửi, không tự gán.
24. @mention (US-INB-12, chỉ ở "Nội bộ"): gõ `@` mở gợi ý từ API, chỉ nhân viên `active` đang xem được hội thoại (cùng hàm phạm vi), tìm theo tên, tối đa 10. Server từ chối người không hợp lệ (422 `MENTION_NOT_ALLOWED`): giữ nội dung ô soạn, báo "Có người được nhắc không xem được hội thoại này".
25. Nút "Tin mẫu" (US-INB-13): mở hộp chọn ở chú thích 31.
26. Panel khách S3 (US-INB-17): tên (ưu tiên họ tên), SĐT che theo `customer.phone.full`, nhãn, hạng, giai đoạn, link "Mở hồ sơ" (tới `customer-profile.md`; ẩn khi thiếu `customer.view`). Dữ liệu qua API khách (S3-10), đúng phạm vi.
27. Người phụ trách như chú thích 21; ghi chú khách (`customer_notes`) chỉ đọc ở đây.
28. Panel **không** hiện dữ liệu da/sức khỏe, kể cả với người có `customer.clinical.view`; dữ liệu đó chỉ ở thẻ riêng của hồ sơ, có log mỗi lần xem.

### Hàng chờ (thay chú thích 17 từ S3) và hộp tin mẫu

```
┌─────────────────────────────────────────┐  ┌─────────────────────────────────────────┐
│ [29] Khách Zalo · Q.1 · Zalo Q.1        │  │ [31] Tin mẫu      Tìm theo tiêu đề [   ]│
│ Chưa có người phụ trách                 │  ├─────────────────────────────────────────┤
├─────────────────────────────────────────┤  │ Chào khách mới · Toàn spa               │
│ Cho mình hỏi giá gội dưỡng sinh?   9:50 │  │ "Dạ chào {ten_khach}, em là…"           │
├─────────────────────────────────────────┤  │ Nhắc lịch · Cơ sở Q.1                   │
│ [30] Bạn trả lời sẽ trở thành người phụ │  │ "Chị {ten_khach} ơi, lịch {gio_hen}…"   │
│ trách khách này.                        │  ├─────────────────────────────────────────┤
│ [Nhập tin nhắn…]        [Tin mẫu] [Gửi] │  │ [32] ⚠ Chưa có lịch hẹn: {gio_hen} để   │
└─────────────────────────────────────────┘  │ trống. [Vẫn chèn] [Hủy]                 │
                                             └─────────────────────────────────────────┘
```

29. Người có `chat.send` + `chat.queue` (hoặc `chat.view` `branch`/`all`) ở cơ sở thấy ô soạn trong hội thoại hàng chờ (`permissions.md` §7.1 mục 2d).
30. Nhắc "Bạn trả lời sẽ trở thành người phụ trách khách này." (ẩn ở chế độ "Nội bộ"). Thắng: chip "(Sale)" của mình hiện ngay, hội thoại rời tab "Chưa phân công" của người khác qua realtime. Thua đua: tin vẫn gửi, báo "Khách đã có người phụ trách khác" (không hiện tên), hội thoại rời danh sách nếu mình chỉ có `assigned` + `chat.queue`.
31. Tin mẫu của tenant ("Toàn spa") và của cơ sở hội thoại; tìm theo tiêu đề; chọn → chèn vào ô soạn, sửa được trước khi gửi. `{ten_khach}` thay bằng tên hiển thị (che nếu tên là SĐT và thiếu quyền), biến lạ giữ nguyên. Người quản lý được tin mẫu (§7.1 mục 2f) thấy thêm "Quản lý tin mẫu" (Cài đặt → Tin mẫu & trường dữ liệu). Rỗng: "Chưa có tin mẫu."
32. `{gio_hen}` chưa có dữ liệu (lịch hẹn S4): để trống, cảnh báo "Chưa có lịch hẹn" trước khi chèn. Gửi tin mẫu là gửi tin thường qua hàng đợi (bất biến 6).

### Chuông thông báo (topbar, `app-shell.md`)

```
┌─────────────────────────────────────────┐
│ [33] Thông báo            [Đọc tất cả]  │
├─────────────────────────────────────────┤
│ ● Hương nhắc bạn trong ghi chú · 9:39   │
│   Chị Thu Hà · Q.1                      │
│ ● Bạn được giao khách · 9:12            │
│   Anh Minh · Q.3                        │
│ ○ Quá hạn trả lời · Hôm qua             │
│   Khách Zalo · Q.1                      │
├─────────────────────────────────────────┤
│ [34] Bạn không còn xem được hội thoại   │
│ này. (khi bấm mục đã mất quyền)         │
└─────────────────────────────────────────┘
```

33. Chấm + số chưa đọc (trần "99+"); danh sách 20 mục mới nhất (cursor): loại (`mention`, `assigned`, `queue`, `sla`), tên khách đã che theo quyền, giờ. "Đọc tất cả"; bấm một mục = đánh dấu đã đọc + mở đúng hội thoại (`mention` cuộn tới ghi chú). Không có nội dung tin/ghi chú. Mục mà người nhận không còn xem được hội thoại: chỉ hiện loại + giờ, không tên khách.
34. Bấm mục đã mất quyền → API 404, trang "Bạn không còn xem được hội thoại này" (cùng thân lỗi 404).

### Mobile: ô soạn "Nội bộ" và chuông (≤ 40 ký tự)

```
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ ← Chị Thu Hà · Q.1  [Chuông 2]  [i] │  │ ← Thông báo          [Đọc tất cả]   │
│ Lan (Sale) · Hoa (KTV)              │  ├─────────────────────────────────────┤
├─────────────────────────────────────┤  │ ● Hương nhắc bạn · 9:39             │
│ ┌───────────────────────────┐       │  │   Chị Thu Hà · Q.1                  │
│ │ Ghi chú nội bộ · khách    │       │  │ ● Bạn được giao khách · 9:12        │
│ │ không thấy · Lan 9:39     │       │  │   Anh Minh · Q.3                    │
│ │ @Hương xếp phòng 15h      │       │  ├─────────────────────────────────────┤
│ └───────────────────────────┘       │  │ Chưa có thông báo nào. (khi rỗng)   │
├─────────────────────────────────────┤  └─────────────────────────────────────┘
│ Trả lời │ Nội bộ        [Tin mẫu]   │
│ [Nhập ghi chú, gõ @ để nhắc] [➤]    │
└─────────────────────────────────────┘
```

Mobile: "Tin mẫu" và gợi ý `@` mở bottom sheet; chuông mở trang riêng; chip người phụ trách thu thành một dòng, "Đổi" nằm trong panel [i].

### Trạng thái rỗng, lỗi (S3)

- Lọc không ra kết quả: "Không có hội thoại phù hợp. Hãy thử thay đổi bộ lọc."
- Gợi ý `@` rỗng: "Không có đồng nghiệp nào khác xem được hội thoại này."
- Lưu ghi chú lỗi: giữ nội dung, "Chưa lưu được ghi chú. [Thử lại]"; xóa quá 15 phút: "Đã quá 15 phút, không xóa được ghi chú."
- Đổi người phụ trách khi người khác vừa đổi: "Người phụ trách vừa thay đổi. [Tải lại]".
- Chuông rỗng: "Chưa có thông báo nào."; lỗi: "Không tải được thông báo. [Thử lại]".

### Biến thể theo quyền (S3)

| Người dùng | Hàng chờ | Người phụ trách | Nội bộ, @ | Tin mẫu |
| --- | --- | --- | --- | --- |
| Chủ sở hữu | gửi, tự gán `sale` | xem + "Đổi" | có | dùng + quản lý toàn spa và cơ sở |
| Quản lý (`branch`) | gửi, tự gán `sale` (cơ sở mình) | xem + "Đổi" (cơ sở mình) | có | dùng + quản lý của cơ sở |
| Bác sỹ (`chat.view` `all`) | gửi, tự gán `sale` (§7.1 mục 2e) | chỉ xem | có | dùng |
| Sale (`assigned` + `chat.queue`) | gửi khi chưa có Sale; sau đó 404 nếu không phụ trách | chỉ xem | có | dùng |
| KTV (`assigned`, không `chat.queue`) | không thấy tab | chỉ xem | có (khách mình) | dùng |
| Custom role chỉ `chat.view` | xem theo phạm vi, không ô soạn | chỉ xem | xem ghi chú, không tạo | không có nút |

## S4: lịch hẹn trong hộp chat

Story: US-BKG-05 (gửi link), US-BKG-08 (tạo lịch), US-BKG-16 (panel lịch hẹn sắp tới), US-BKG-12 (tin tự động). Quyền: `permissions.md` §7.2 mục 2, 5. Phần này chỉ thêm vào panel khách và dòng tin; không đổi số chú thích cũ. Tên, SĐT là dữ liệu giả.

```
┌─────────────────────┐
│ [29] Khách          │
│ (TH) Chị Thu Hà     │
│ 09xx xxx 123        │
│ ...panel S3...      │
│ [30] Lịch hẹn sắp   │
│ tới                 │
│ 15/11 15:00 Peel da │
│  ◐ Chờ duyệt        │
│ 18/11 09:30 Da cơ   │
│  bản · ● Đã xác nhận│
│ [Xem tất cả →]      │
│ [31] [Tạo lịch hẹn] │
│ [32] [Gửi link đặt  │
│       lịch]         │
└─────────────────────┘
 ┌──────────────────────────────┐
 │ [33] Tin tự động · 15:02     │
 │ Dạ Cơ sở Q.1 đã nhận yêu cầu │
 │ Peel da của chị lúc 15:00... │
 │ ✓ Đã gửi                     │
 └──────────────────────────────┘
```

29. Panel khách S3 giữ nguyên, thêm phía dưới các khối S4.
30. "Lịch hẹn sắp tới": tối đa 3 lịch của khách trong hội thoại, mỗi dòng giờ + dịch vụ + trạng thái; chỉ lịch người xem thấy theo `appointment.view`; bấm mở `/lich-hen?id=<uuid>` (`appointments.md`); "Xem tất cả" mở hồ sơ khách. Rỗng: "Chưa có lịch hẹn sắp tới."
31. "Tạo lịch hẹn": chỉ khi có `appointment.create` phủ khách (cùng điều kiện `customer.view`, `permissions.md` §7.2 mục 2); mở form `appointments.md` với khách và cơ sở điền sẵn.
32. "Gửi link đặt lịch": cần `appointment.create` phủ khách và `chat.send` trong hội thoại. Tạo link khóa theo cơ sở của hội thoại (tài khoản Zalo của cơ sở đó), rồi đưa link vào ô soạn để nhân viên gửi qua `POST /api/conversations/:id/messages` như tin thường, đi qua hàng đợi gửi (trạng thái đang gửi/đã gửi/lỗi như S2). Hội thoại nhóm: không có nút.
33. Tin hệ thống gửi (đã nhận yêu cầu, xác nhận, đề xuất giờ, từ chối) hiện kiểu tin spa với nhãn "Tin tự động"; không có tên nhân viên, **không** làm ai thành người phụ trách (khác tin của Sale). Mẫu: `booking-settings.md` khối 8.

Mobile (≤ 40 ký tự): panel [i] là bottom sheet; "Lịch hẹn sắp tới" mỗi lịch hai dòng; "Tạo lịch hẹn" và "Gửi link đặt lịch" là hai nút xếp dọc cuối sheet.

Trạng thái lỗi: 422 `BOOKING_LINK_NOT_ALLOWED` → "Không gửi được link đặt lịch trong nhóm hoặc hội thoại chưa có khách." (nút ẩn ở nhóm, lỗi chỉ gặp khi trạng thái cũ); 409 `BOOKING_DISABLED` → "Spa chưa mở đặt lịch trực tuyến. Chủ sở hữu bật ở Cài đặt → Đặt lịch." (nút vẫn hiện, bấm ra lỗi này). Tải lịch lỗi: "Không tải được lịch hẹn. [Thử lại]".

| Người dùng | Lịch hẹn sắp tới | Tạo lịch hẹn | Gửi link đặt lịch |
| --- | --- | --- | --- |
| Chủ sở hữu | mọi lịch của khách | có | có |
| Quản lý (`branch`) | lịch ở cơ sở mình | có (khách cơ sở chính trong cơ sở mình) (bỏ ở S15-11) | có |
| Sale (`assigned`) | lịch của khách mình phụ trách | có, vào "Chờ duyệt" | có (khi có `chat.send`) |
| KTV (`own`) | chỉ lịch mình là người làm | không (không có `appointment.create`) | không |
| Bác sỹ | lịch theo `appointment.view` | không | không |
| Custom role chỉ `chat.view` | không có khối | không | không |

## S15: nhãn kênh và hàng chờ Zalo dùng chung

Nguồn: (ADR 0003; story US-INB-18, US-INB-19, US-INB-20; task S15-04, S15-05, S15-11). Nhãn cơ sở ở dòng hội thoại và dòng "Cơ sở chính" của panel khách trong các khung ASCII ở trên đúng tới S15-11 (không sửa khung cũ).

```
┌──────────────────────────────┬────────────────────────────────────┬───────────────────────────┐
│ [Tất cả] [Của tôi] [Chưa PC] │ Chị Lan · Zalo: Spa Hoa Mai        │ Chị Lan                   │
│ Tìm khách…    [Zalo ▾]  [1]  │ SĐT 09xx xxx 123                   │ SĐT 09xx xxx 123          │
│ ● Chị Lan            09:41   │      Em muốn đặt lịch chiều nay    │ Zalo: Spa Hoa Mai     [4] │
│   Spa Hoa Mai · Chưa PC  [2] │ Dạ chị muốn làm ở cơ sở nào ạ?     │ (dùng chung Q.1, Q.3)     │
│ ○ Anh Minh           09:12   │                                    │ Phụ trách: —              │
│   Spa Hoa Mai Q3 · Mai       │                                    │ Nhãn: Khách mới           │
│                              │ [Tin mẫu] [Gửi link đặt lịch] [3]  │ [Xem hồ sơ khách hàng]    │
│                              │ Nhập tin…                   [Gửi]  │                           │
└──────────────────────────────┴────────────────────────────────────┴───────────────────────────┘
┌──────────────────────────────────────┐
│ Gửi link đặt lịch                [3] │
│ Zalo này dùng ở nhiều cơ sở.         │
│ Chọn cơ sở: (•) Q.1 – Lê Lợi         │
│             ( ) Q.3 – Võ Văn Tần     │
│ [Hủy]                     [Gửi link] │
└──────────────────────────────────────┘
```

1. Bộ lọc "Zalo" thay bộ lọc cơ sở: liệt kê Zalo thuộc danh sách các cơ sở trong phạm vi (M4).
2. Mỗi dòng hiện nhãn kênh = tên Zalo thay tên cơ sở; hội thoại của Zalo dùng chung không thuộc riêng cơ sở nào (A8). Khách lạ nhắn Zalo dùng chung nằm ở "Chưa phân công" của mọi cơ sở trong danh sách; Sale có `chat.queue` ở một cơ sở đó thấy và nhận push `queue`; nhắn đầu tiên tự gán (US-INB-19; M5).
3. "Gửi link đặt lịch": Zalo thuộc từ 2 cơ sở → hộp chọn cơ sở (danh sách của Zalo ∩ phạm vi `appointment.create`); một cơ sở → tự chọn, không hiện hộp (US-INB-20). "Tin mẫu" = toàn spa + các cơ sở trong danh sách mà người dùng phủ (M12).
4. Panel khách bỏ dòng "Cơ sở chính" từ S15-11, thêm "Zalo: <tên Zalo> (dùng chung …)" (A7); SĐT che `09xx xxx 123` khi thiếu `customer.phone.full`.

### Biến thể theo quyền

| Role | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu | mọi Zalo, mọi hội thoại | trả lời; gửi link, chọn mọi cơ sở trong danh sách của Zalo |
| Quản lý (`branch`) | hội thoại của mọi Zalo thuộc danh sách cơ sở mình, kể cả Zalo dùng chung | trả lời; gửi link, chọn cơ sở trong phạm vi `appointment.create` |
| Sale (`assigned` + `chat.queue` `branch`) | "Của tôi" + "Chưa phân công" của Zalo thuộc danh sách cơ sở mình; Zalo ngoài danh sách → 404 | nhắn đầu tiên tự gán; trả lời khách mình |
