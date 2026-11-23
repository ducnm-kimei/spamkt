# Wireframe: Campaign chăm sóc

Brief: §10, §7 (segment) · Story: US-CMP-01…16 · Vai trò: Chủ sở hữu (`campaign.*` `all`), Quản lý (`campaign.*` `branch`); role khác không thấy menu · Chốt S6-01: 2026-11-24

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Campaigns.tsx` (đầu trang có eyebrow "CHĂM SÓC ĐÚNG LÚC, GẮN KẾT DÀI LÂU", dải thông báo "Chỉ gửi cho khách có trong CRM…", tab loại, lưới thẻ hai cột, hộp thoại tạo theo bước, mục "Hàng rào an toàn" chỉ đọc); khung chung `app-shell.md`. Khác demo (theo story, không theo demo): thẻ không có "Đã xem"/"Phản hồi"/"Đặt lịch" (S7, Q-33); tab Theo sự kiện/Drip/Tái kích hoạt hiện "Sắp có"; bước "Loại chiến dịch" chỉ chọn được Broadcast; hàng rào là danh sách chỉ đọc (không ô tích); thêm bước chọn cơ sở + tài khoản Zalo và trạng thái Chờ duyệt.

**Route:** danh sách `/campaign?loai=tat-ca|broadcast|su-kien|drip|tai-kich-hoat&trang-thai=…`; chi tiết `/campaign/<id>`; người nhận `/campaign/<id>?tab=nguoi-nhan`; tạo `/campaign/moi` (hộp thoại trên PC, trang riêng trên mobile); segment `/campaign/segment`; cài đặt `/cai-dat/campaign`. Bộ chọn cơ sở ở topbar chỉ lọc trong phạm vi được cấp.

## Danh sách (PC)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ CHĂM SÓC ĐÚNG LÚC, GẮN KẾT DÀI LÂU                                                   │
│ [1] Campaign chăm sóc                              [Segment] [+ Tạo campaign]        │
│ [2] ⛨ Chỉ gửi cho khách có trong CRM. Mọi tin đều qua hàng đợi theo tài khoản Zalo. │
│ [3] [Tất cả] [Broadcast] [Theo sự kiện · Sắp có] [Drip · Sắp có] [Tái kích hoạt · Sắp có] │
│     Trạng thái: [Tất cả ▾]                                                           │
│ ┌────────────────────────────────────┐ ┌────────────────────────────────────┐        │
│ │ ✿                 [4][Đang gửi]   │ │ ✿              [Tự tạm dừng]       │        │
│ │ Ưu đãi 20/10 khách VIP             │ │ Tri ân khách thân thiết            │        │
│ │ Broadcast · CS Quận 1 · Zalo Spa Q1│ │ Broadcast · CS Quận 1              │        │
│ │ [5] 312 dự kiến                     │ │ ⚠ [6] Tỉ lệ lỗi 14% vượt ngưỡng 10%. │        │
│ │ Đã gửi 120 · Lỗi 2 · Bỏ qua 41 · Chờ 149 │ Kiểm tra phiên Zalo trước khi tiếp tục.│   │
│ │ [Xem chi tiết] [⏸ Tạm dừng]          │ │ [Xem chi tiết] [▶ Tiếp tục]          │        │
│ └────────────────────────────────────┘ └────────────────────────────────────┘        │
│ [Tải thêm]                                                                           │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

1. Nút "Tạo campaign" và "Segment" khi có `campaign.create` (ẩn/hiện; server vẫn quyết).
2. Dải thông báo cố định như demo.
3. Tab loại; S6 chỉ Broadcast có dữ liệu, tab khác mờ kèm "Sắp có" (S7). Lọc trạng thái: Nháp, Chờ duyệt, Đã lên lịch, Đang gửi, Tạm dừng, Tự tạm dừng, Hoàn thành, Đã hủy, Bị từ chối.
4. Nhãn trạng thái luôn kèm chữ (không chỉ màu).
5. Số liệu: dự kiến (bản chụp lúc bắt đầu, trước đó là số xem trước), Đã gửi, Lỗi, Bỏ qua, Chờ. Cập nhật realtime.
6. Tự tạm dừng: dải vàng nêu lý do mã đã dịch (`error_rate` kèm %, `channel_down` "Zalo của cơ sở mất kết nối", `tenant_suspended`). "Tiếp tục" chỉ hiện với `campaign.approve`.

## Chi tiết

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ ← Campaign   Ưu đãi 20/10 khách VIP   [Đang gửi]          [⏸ Tạm dừng] [Hủy]          │
│ [Tổng quan] [Người nhận]                                                             │
│ ┌───────────────────────────────┐ ┌────────────────────────────────────────────────┐ │
│ │ Nội dung (xem trước)          │ │ Bắt đầu 20/10 09:00 · CS Quận 1 · Zalo Spa Q1 │ │
│ │ ┌───────────────────────────┐ │ │ Segment: Khách VIP · tạo trước 01/10 (bản chụp)│ │
│ │ │ Chào chị Ngọc Anh 🌷 ...   │ │ │ Dự kiến 312 · Đã gửi 120 · Lỗi 2 · Chờ 149   │ │
│ │ └───────────────────────────┘ │ │ Bỏ qua 41: không nhận 6 · hội thoại mở 12 ·    │ │
│ │                               │ │   liên hệ 24h 9 · tần suất 8 · chưa có chat 6 │ │
│ │ [7] ⛨ Hàng rào an toàn (chỉ đọc)│ │ [8] Lịch sử: Tạo (Lan) · Duyệt (Chủ) · Bắt đầu  │ │
│ │ ✓ 08:00–20:00 ✓ ≤2 tin/khách/7 ngày ✓ bỏ hội thoại mở, liên hệ 24h               │ │
│ │ ✓ loại danh sách không nhận ✓ hạn mức thấp cho khách chưa kết bạn ✓ dừng khi lỗi >10% │
│ └───────────────────────────────┘ └────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

7. Hàng rào hiện giá trị đã chụp lúc duyệt; không có ô tích.
8. Lịch sử trạng thái: người (tên nhân viên), thời điểm, mã lý do; lý do từ chối chỉ người tạo và người duyệt thấy.

Tab **Người nhận**: bảng Khách · Trạng thái · Lý do · Thời điểm; lọc trạng thái/lý do; tên khách theo `customer.view`, không có thì "Khách #a1b2"; SĐT luôn che; nút "Mở hội thoại" theo `chat.view`.

## Máy trạng thái

```
  [Nháp] ───────────┬──gửi duyệt──► [Chờ duyệt] ──từ chối──► [Bị từ chối]
                    │                    │                       │
                    │                    │ duyệt                 │ sửa, gửi duyệt lại / lên lịch thẳng
                    │ lên lịch thẳng     ▼                       │
                    └──────────────► [Đã lên lịch] ◄─────────────┘
                                         │ tới giờ bắt đầu
                                         ▼
                                    [Đang gửi] ──hết người nhận──► [Hoàn thành]
                                     │       │
                     tạm dừng tay    │       │ lỗi vượt ngưỡng · Zalo mất kết nối · tenant tạm ngưng
      (từ Đã lên lịch hoặc Đang gửi) ▼       ▼
                                [Tạm dừng] [Tự tạm dừng]
                                     │       │
                                     ├───────┴──tiếp tục──► Đã lên lịch (chưa tới giờ) hoặc Đang gửi
                                     └──sửa──► [Chờ duyệt] (phải duyệt lại)

  Mọi trạng thái chưa cuối ──hủy──► [Đã hủy]          Trạng thái cuối: Hoàn thành, Đã hủy
```

Cạnh: `draft|rejected → pending_approval|scheduled`; `pending_approval → scheduled|rejected`; `scheduled → running`; `scheduled|running → paused`; `running → auto_paused|completed`; `paused|auto_paused →` tiếp tục → `scheduled` (chưa tới `starts_at`) hoặc `running`, chỉ khi chưa sửa sau duyệt (`edited_since_approval = false`, không thì 409 `INVALID_TRANSITION`), hoặc sửa → `pending_approval`; mọi trạng thái chưa cuối (`draft`, `pending_approval`, `scheduled`, `running`, `paused`, `auto_paused`, `rejected`) → `cancelled`. Trạng thái cuối: Hoàn thành, Đã hủy. Mỗi lần chuyển ghi `campaign_status_history`; chi tiết ở `erd.md` mục 16 "Máy trạng thái `campaigns.status`".

Nút theo trạng thái và quyền (điều kiện đầy đủ ở `permissions.md` §7.6 mục 3; nút ẩn khi không đủ quyền, server vẫn quyết):

| Trạng thái | Nút | Hiện khi |
| --- | --- | --- |
| Nháp, Bị từ chối | Sửa, Gửi duyệt | `campaign.create` phủ |
| Nháp, Bị từ chối | Xác nhận lên lịch | `campaign.approve` `all`, hoặc duyệt tắt và `campaign.approve` phủ |
| Chờ duyệt | Duyệt, Từ chối (bắt buộc lý do) | Duyệt bật: `campaign.approve` `all`; duyệt tắt: `campaign.approve` phủ; không hiện với người tạo |
| Đã lên lịch, Đang gửi | Tạm dừng | `campaign.create` hoặc `campaign.approve` phủ |
| Tạm dừng | Tiếp tục | Người đã tạm dừng hoặc `campaign.approve` phủ |
| Tự tạm dừng | Tiếp tục | Chỉ `campaign.approve` phủ |
| Tạm dừng, Tự tạm dừng | Sửa (về Chờ duyệt) | `campaign.create` phủ |
| Mọi trạng thái chưa cuối | Hủy (hộp xác nhận) | `campaign.create` hoặc `campaign.approve` phủ |
| Hoàn thành, Đã hủy | (chỉ xem) | — |

## Người nhận

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [Tổng quan] [Người nhận]                                                             │
│ Trạng thái [Tất cả ▾]  Lý do [Tất cả ▾]                                              │
│ Khách            SĐT            Trạng thái       Lý do                    Thời điểm   │
│ Ngọc Anh         09xx xxx 123   Đã gửi           —                        20/10 09:04 │
│ Khách #a1b2      09xx xxx 456   Bỏ qua           Đang có hội thoại mở     20/10 09:00 │
│ Thu Hà           09xx xxx 789   Lỗi              Gửi thất bại             20/10 09:06 │
│ Minh Thư         09xx xxx 321   Chờ              —                        —           │
│                                                     [Mở hội thoại]                    │
│ [Tải thêm]                                                                           │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

- Cột Khách: tên khi có `customer.view` phủ khách, không thì "Khách #<4 ký tự đầu id>". SĐT luôn che.
- Trạng thái: Chờ, Trong hàng đợi, Đã gửi, Lỗi, Bỏ qua, Không rõ (nhãn luôn kèm chữ).
- Lý do: nhãn bỏ qua theo `permissions.md` §7.7; Lỗi hiện câu theo mã lỗi gửi.
- Lọc theo trạng thái và lý do; phân trang cursor ("Tải thêm"). Không có nút xuất.
- "Mở hội thoại" chỉ khi có `chat.view` phủ hội thoại.
- Mobile: mỗi người nhận là một thẻ (tên, trạng thái, lý do, thời điểm).

## Tạo campaign (hộp thoại theo bước)

```
┌──────────────────────── Tạo campaign chăm sóc ────────────────────────┐
│ 1. Loại & nơi gửi  2. Đối tượng  3. Nội dung  4. Lịch gửi  5. Hàng rào  6. Xác nhận │
│ ── Bước 2: Đối tượng ──────────────────────────────────────────────── │
│ Segment [Khách VIP ▾]  [+ Tạo segment mới]                           │
│ ┌──────────────┐  [9] 312 khách phù hợp sau loại trừ an toàn          │
│ │ 👥  312      │  Lọc ra 380 · không có chat với Zalo này 41 ·        │
│ └──────────────┘  không nhận 6 · hội thoại mở 12 · liên hệ 24h 9      │
│ Xem mẫu: Ngọc Anh · Thu Hà · … (chỉ khi có quyền xem khách)          │
│                                    [Quay lại]  [Tiếp tục →]          │
└──────────────────────────────────────────────────────────────────────┘
```

- Bước 1: tên campaign; loại (Broadcast chọn được, ba loại khác mờ "Sắp có"); cơ sở (trong phạm vi) và tài khoản Zalo `active` của cơ sở; không có tài khoản kết nối → chặn với liên kết tới Kết nối Zalo.
- Bước 2: [9] số tính ở server cho đúng tài khoản gửi; số tại lúc gửi có thể khác (segment động), ghi chú nhỏ.
- Bước 3: ô nội dung (đếm ký tự), nút chèn `{ten_khach}`, `{co_so}`, `{link_dat_lich}`; khung xem trước bong bóng Zalo với khách mẫu; không có tải ảnh (Q-56).
- Bước 4: ngày giờ bắt đầu (`Asia/Ho_Chi_Minh`), chỉ chọn trong khung giờ gửi; ghi chú "Tin chỉ được đưa vào hàng đợi trong khung 08:00–20:00. Tin chat tay luôn được ưu tiên."
- Bước 5: danh sách hàng rào chỉ đọc như mục 7, kèm hạn mức tài khoản (Q-01: "chốt sau PoC").
- Bước 6: tóm tắt; nút "Gửi duyệt" (cần duyệt) hoặc "Xác nhận lên lịch"; "Lưu nháp" ở mọi bước.

## Segment

```
┌──────────────────────────────────────────────────────────────────────┐
│ Segment   [+ Segment mới]                                            │
│ Khách VIP · CS Quận 1 · 380 khách · dùng bởi 2 campaign   [Sửa][Lưu trữ] │
│ ── Sửa segment ───────────────────────────────────────────────────── │
│ Tên [Khách VIP]   Phạm vi [CS Quận 1 ▾ | Toàn spa (cần all)]          │
│ Hạng [VIP ×]  Nhãn có [Da nhạy cảm ×]  Nhãn không có [ ]               │
│ Giai đoạn [ ] Giới tính [ ] Tháng sinh [ ] Nguồn [ ]                   │
│ Người phụ trách [Có Sale ▾]  Lịch hoàn thành [từ __ đến __ | chưa từng] │
│ Tạo hồ sơ [từ __ đến __]                       → 380 khách [Lưu]       │
└──────────────────────────────────────────────────────────────────────┘
```

Segment đang được campaign đã lên lịch/đang gửi dùng: nút Sửa mờ, giải thích "Đang được campaign sử dụng".

## Cài đặt → Campaign (`/cai-dat/campaign`, `tenant.settings`)

```
│ Khung giờ gửi   [08:00] – [20:00]   (trong 08:00–20:00)              │
│ Tối đa mỗi khách [2 ▾] tin / 7 ngày (1–2)                            │
│ Tự tạm dừng khi lỗi vượt [10 ▾] % (5–10)                             │
│ Campaign cần Chủ sở hữu duyệt  [● Bật]                               │
│ Hạn mức mỗi tài khoản (chỉ đọc): 20 tin/giờ · 150/ngày; campaign ≤ 14/giờ · 105/ngày; │
│   khách chưa kết bạn ≤ 3/giờ · 25/ngày. Con số chốt sau PoC.          │
```

## Hồ sơ khách và hộp chat

- Hồ sơ khách: nhãn "Không nhận campaign" cạnh hạng; menu "Khách từ chối nhận tin" / "Khách đồng ý nhận lại" (`customer.edit`), hộp xác nhận chọn lý do mã.
- Hộp chat: tin campaign có nhãn "Campaign" (như "Tin tự động"); dòng hệ thống nội bộ "Khách đã yêu cầu dừng nhận tin campaign"; panel khách hiện nhãn không nhận.
- Tin campaign chỉ xuất hiện trong hộp chat khi bắt đầu gửi (tin được tạo trong job gửi); tin của người nhận bị bỏ qua không hiện.

## Mobile 390 px

Danh sách là các thẻ một cột; tab loại cuộn ngang; nút "Tạo campaign" ở đầu trang. Tạo campaign là trang riêng theo bước, một bước một màn, nút điều hướng dính đáy. Chi tiết: tab Tổng quan/Người nhận, bảng người nhận thành danh sách. Segment sửa trên trang riêng (bộ lọc xếp dọc).

## Trạng thái rỗng, lỗi, quyền

- Chưa có campaign: minh họa + "Tạo campaign đầu tiên" (chỉ khi có `campaign.create`).
- Không có tài khoản Zalo kết nối ở cơ sở: thông báo + liên kết Kết nối Zalo (`channel.view`).
- 409 `VERSION_CONFLICT`: "Campaign vừa được người khác thay đổi" + tải lại; 409 `SEGMENT_IN_USE`, `INVALID_TRANSITION`; 422 `OUTSIDE_SEND_WINDOW`, `TEMPLATE_INVALID`, `CAMPAIGN_KIND_UNAVAILABLE`.
- 403 `CAMPAIGN_DISABLED` (gói chưa có Campaign): menu ẩn; truy cập thẳng route → thông báo "Gói hiện tại chưa có tính năng Campaign. Liên hệ để nâng gói."
- 403 `CAMPAIGN_SELF_APPROVAL`: "Không thể tự duyệt campaign do chính bạn tạo" (nút Duyệt vốn ẩn với người tạo).
- 409 `CAMPAIGN_LIMIT_REACHED`: nêu giới hạn 5 campaign đang lên lịch/đang gửi mỗi cơ sở hoặc 5.000 người nhận.
- 422 `CAMPAIGN_CHANNEL_UNAVAILABLE`: "Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này" + liên kết Kết nối Zalo.
- Câu hiển thị đầy đủ: `permissions.md` §7.7.
- Thiếu quyền: menu ẩn; truy cập thẳng route → trang 403 chung; campaign ngoài phạm vi → 404.
