# Wireframe: Campaign chăm sóc

Brief: §10, §7 (segment) · Story: US-CMP-01…16 · Vai trò: Chủ sở hữu (`campaign.*` `all`), Quản lý (`campaign.*` `branch`); role khác không thấy menu · Chốt S6-01: 2026-11-24

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Campaigns.tsx` (đầu trang có eyebrow "CHĂM SÓC ĐÚNG LÚC, GẮN KẾT DÀI LÂU", dải thông báo "Chỉ gửi cho khách có trong CRM…", tab loại, lưới thẻ hai cột, hộp thoại tạo theo bước, mục "Hàng rào an toàn" chỉ đọc); khung chung `app-shell.md`. Khác demo (theo story, không theo demo): thẻ không có "Đã xem"/"Phản hồi"/"Đặt lịch" (S7, Q-33); tab Theo sự kiện/Drip/Tái kích hoạt hiện "Sắp có"; bước "Loại chiến dịch" chỉ chọn được Broadcast; hàng rào là danh sách chỉ đọc (không ô tích); thêm bước chọn cơ sở + tài khoản Zalo và trạng thái Chờ duyệt.

**Cập nhật S17 (10/12/2026):** "Tạo campaign" mở màn **chọn mẫu** trước (5 mẫu cố định: Ưu đãi gửi một lần, Cảm ơn sau dịch vụ, Chúc mừng sinh nhật, Chào khách mới, Mời quay lại; hoặc "Tự tạo từ đầu"). Wizard còn **5 bước**: bước "Hàng rào" gộp vào Xác nhận (mục thu gọn). Bước Đối tượng của campaign gửi một lần có nút nhóm dựng sẵn (Tất cả, VIP, Thân thiết). Nhãn hiển thị: Broadcast → "Gửi một lần", Drip → "Chuỗi tin", Segment → "Nhóm khách" (ở bước chọn). Chi tiết: `docs/plan/tasks/S17.md`.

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
│ Hạn mức mỗi tài khoản (chỉ đọc): khách chưa kết bạn ≤ 12 tin         │
│   campaign/giờ, bạn bè theo hạn mức chung (chủ dự án 30/12/2026).     │
│   Mọi tin cách nhau ≥ 2 giây (A16).                                  │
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

## S7: Danh sách

Story: US-CMP-17…25; phần S7 bổ sung cho các khối S6 ở trên. Giữ khung demo `Campaigns.tsx`, lưới thẻ hai cột; bốn tab loại đều có dữ liệu khi API đã bật. Khác demo: bỏ chỉ số xem tin theo Q-33; dùng nhãn Đã trả lời và Lịch phát sinh với cách tính ở báo cáo.

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [1] Campaign chăm sóc                                      [Segment] [+ Tạo campaign]   │
│ [Broadcast] [Theo sự kiện] [Drip] [Tái kích hoạt]         Trạng thái [Tất cả ▾]            │
│ ┌───────────────────────────────────────┐ ┌───────────────────────────────────────────┐ │
│ │ Tri ân tháng 12 · Broadcast           │ │ Sau Peel · Theo sự kiện                   │ │
│ │ Gửi một lần · 01/12 09:00             │ │ Hoàn thành Peel · sau 1 ngày               │ │
│ │ Đã gửi 80 · Lỗi 1 · Đang chờ 19       │ │ Kết thúc 25/02 · Đang chạy                 │ │
│ │ Đã trả lời 8 · Lịch phát sinh 3        │ │ Đã gửi 20 · Lỗi 0 · Đang chờ 5             │ │
│ │ [Xem chi tiết] [Tạm dừng]             │ │ Đã trả lời 2 · Lịch phát sinh 1            │ │
│ └───────────────────────────────────────┘ └───────────────────────────────────────────┘ │
│ ┌───────────────────────────────────────┐ ┌───────────────────────────────────────────┐ │
│ │ Chào khách mới · Drip                 │ │ Mời quay lại · Tái kích hoạt               │ │
│ │ Khách mới · sau 1 giờ                 │ │ Chưa quay lại 60 ngày · Kết thúc 25/02      │ │
│ │ Kết thúc 25/02 · Đang chạy            │ │ Đã gửi 40 · Lỗi 1 · Đang chờ 9             │ │
│ │ Đã gửi 180 · Lỗi 1 · Đang chờ 15      │ │ Đã trả lời 4 · Lịch phát sinh 2            │ │
│ │ Đã trả lời 18 · Lịch phát sinh 3       │ │ [Xem chi tiết] [Tạm dừng]                  │ │
│ │ [2] Ngày 0 · Chào mừng →              │ │                                           │ │
│ │ Ngày 2 · Hỏi thăm                     │ │                                           │ │
│ │ [Xem chi tiết] [Tạm dừng]             │ │                                           │ │
│ └───────────────────────────────────────┘ └───────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

1. Thẻ có loại, kích hoạt tóm tắt, cơ sở/tài khoản gửi, trạng thái và các số đếm như hình; ba loại chạy liên tục có “Kết thúc dd/mm”. Broadcast giữ lịch gửi và cách kết thúc S6. Lọc chỉ trong phạm vi campaign; loại API chưa bật vẫn “Sắp có”.
2. Sơ đồ nằm trong thẻ Drip, mốc ngày cộng dồn như demo; bấm mở chi tiết. Mobile 390 px: thẻ một cột, tab cuộn ngang, mỗi dòng ≤ 40 cột; số đếm chia hai dòng.

## S7: Tạo campaign

```text
┌──────────────────────────── Tạo campaign chăm sóc ─────────────────────────────────────┐
│ 1. Loại & nơi gửi · 2. Đối tượng · 3. Nội dung                                          │
│ 4. Lịch & thời hạn · 5. Hàng rào · 6. Xác nhận                                          │
│ [3] Loại [Drip ▾] · Cơ sở [Q.1 ▾] · Zalo [Spa Q1 ▾]                                    │
│ Điểm vào [Khách mới ▾] · Độ trễ [1 giờ]                                                 │
│ [4] Bước 3: Nội dung                                                                  │
│ Bước 1 · Sau [0] ngày  [Chào chị {ten_khach}, cảm ơn chị đã đến spa…]                     │
│ Bước 2 · Sau [2] ngày  [Chị cần tư vấn thêm không? {link_dat_lich}]                       │
│ [+ Thêm bước] (tối đa 5)                                                              │
│ Ngày 0 · Chào mừng → Ngày 2 · Hỏi thăm                                                 │
│ [5] Bắt đầu [01/12/2026 09:00] · Ngày kết thúc [25/02/2027] [còn 86 ngày]                │
│ [6] Xem trước khách mẫu: Ngọc Anh · bong bóng nội dung từng bước                         │
│ [Lưu nháp]                                               [Quay lại] [Tiếp tục →]        │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

3. **B1 Loại & nơi gửi:** Broadcast / Theo sự kiện / Drip / Tái kích hoạt; loại API chưa bật mờ “Sắp có”. Tên, cơ sở và tài khoản Zalo `active` như S6. Theo sự kiện chọn Hoàn thành dịch vụ (đa chọn dịch vụ của cơ sở hoặc “Mọi dịch vụ”, độ trễ 1 giờ–30 ngày), Sinh nhật, hoặc Khách mới (độ trễ 1 giờ–7 ngày). Drip chọn điểm vào Vào segment hoặc một sự kiện trên. Tái kích hoạt: N ngày 30–365, mặc định 60 (Q-61 (a)).
4. **B2 Đối tượng:** segment tùy chọn, bắt buộc với Vào segment; Broadcast vẫn cần segment như S6. Tái kích hoạt/Vào segment hiện “Đủ điều kiện 125 · Còn lại sau loại trừ 100”, kèm số loại theo từng quy tắc S6. Với sự kiện: “Người nhận xác định khi sự kiện xảy ra”. **B3 Nội dung:** sự kiện/tái kích hoạt có một ô; Drip có 2–5 bước “Sau [n] ngày” (0–60 ngày so với bước trước, bước 1 từ lúc vào), mỗi bước một nội dung, [+ Thêm bước] bị vô hiệu khi đủ 5; sơ đồ ngày cộng dồn. Chỉ chữ + biến S6, ảnh chờ PoC (Q-56).

5. **B4 Lịch & thời hạn:** bắt đầu theo giờ VN; **Ngày kết thúc bắt buộc** cho ba loại chạy liên tục, sau ngày bắt đầu và ≤ 90 ngày từ kích hoạt; chip “còn n ngày” (Q-69 (a)). **B5 Hàng rào (chỉ đọc):** giữ hàng rào S6 và thêm đúng các dòng:

   - “Mỗi khách tối đa một lượt mỗi campaign (sinh nhật: mỗi năm)”
   - “Dừng chuỗi khi khách trả lời, đặt lịch qua link, từ chối nhận, rời segment hoặc hồ sơ được gộp”
   - “Tin quá 24 giờ so với mốc dự kiến bị bỏ, không gửi dồn”
   - “Tự kết thúc vào ngày kết thúc; gia hạn cần duyệt lại”

6. **B6 Xác nhận:** tóm tắt loại, kích hoạt, đối tượng, các bước và thời hạn; xem trước từng tin với khách mẫu dùng dữ liệu giả. Nút Gửi duyệt/Xác nhận lên lịch theo S6; mọi kiểm tra được server kiểm lại. Khác demo: cấu hình kích hoạt, thời hạn, luồng duyệt và hàng rào chỉ đọc theo Q-58…Q-60, Q-69. Mobile 390 px: một bước mỗi màn, nút điều hướng dính đáy; sơ đồ xếp dọc, dòng ≤ 40 cột.

Lỗi hiện **dưới trường tương ứng**, giữ dữ liệu đã nhập; chép câu từ `permissions.md` §7.9:

| Trường | Mã | Câu hiển thị |
| --- | --- | --- |
| Kích hoạt (B1) | `TRIGGER_INVALID` | Cấu hình kích hoạt không hợp lệ. |
| Chuỗi bước (B3) | `STEPS_INVALID` | Chuỗi cần 2–5 bước, cách 0–60 ngày. |
| Ngày kết thúc (B4) | `END_DATE_REQUIRED` | Cần chọn ngày kết thúc. |
| Ngày kết thúc (B4) | `END_DATE_INVALID` | Ngày kết thúc sau ngày bắt đầu, tối đa 90 ngày. |

## S7: Chi tiết và báo cáo

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [7] Chào khách mới · Drip · Khách mới sau 1 giờ                 [Tạm dừng] [Hủy]         │
│ Đến 25/02 (còn 86 ngày) · Lần kiểm gần nhất 09:00                                        │
│ Campaign chưa được kiểm trong 2 giờ. Tạm dừng rồi Tiếp tục để chạy lại.                  │
│ [Tổng quan] [Lượt] [Người nhận] [Lịch sử]                                                │
│ Ngày 0 · Chào mừng (12 khách) → Ngày 2 · Hỏi thăm (3 khách)                              │
│ [8] Báo cáo · Khoảng ngày [01/12 00:00]–[02/12 23:59] · Giờ VN                           │
│ Dự kiến 200 · Đã gửi 180 · Lỗi 1 · Bỏ qua 4 · Đang chờ 15                                │
│ Đã trả lời 18 · 10% (/ Đã gửi, 72 giờ) · Lịch phát sinh 3 · Đã hoàn thành 2 (7 ngày)      │
│ Lỗi: not_connected 1 · Bỏ qua: Đủ số tin trong 7 ngày 3 · Chưa có hội thoại trên Zalo này 1│
│ Bước  Dự kiến  Đã gửi  Lỗi  Bỏ qua  Đang chờ  Đã trả lời / %   Lịch / Hoàn thành         │
│ 1     100      85      0    3       12        10 / 11,8%        2 / 1                    │
│ 2     100      95      1    1       3         8 / 8,4%          1 / 1                    │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

7. Dải cảnh báo chỉ hiện khi `last_tick_at` cũ quá 2 giờ; Tạm dừng/Tiếp tục theo quyền S6 để khởi động chuỗi lập lịch mới (quyết định 51). Số trên sơ đồ là khách đang ở từng bước. Người nhận thêm lọc bước; Lịch sử giữ trạng thái/người/thời điểm như S6.
8. Báo cáo chỉ số tổng hợp theo `Asia/Ho_Chi_Minh`: Lỗi nhóm mã gửi, Bỏ qua dùng nguyên nhãn `permissions.md` §7.7/§7.9. Đã trả lời theo Q-64 (a): cùng hội thoại trong 72 giờ, trừ opt-out, quy cho tin campaign gần nhất; tỉ lệ chia Đã gửi (0 tin → “—”). Lịch phát sinh theo Q-63 (a): qua link có mã campaign, tạo trong 7 ngày từ tin chứa link, kèm số đã hoàn thành. Không có tên/SĐT/nội dung trả lời hoặc nút xuất (Q-65 (2a)); số liệu cập nhật realtime như S6. Khác demo: khối báo cáo, bảng bước và cảnh báo theo US-CMP-19, -21, -23. Mobile 390 px: chỉ số thành thẻ, bảng bước thành từng khối dọc, tab cuộn ngang; dòng ≤ 40 cột.

## S7: Lượt

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [9] [Tổng quan] [Lượt] [Người nhận] [Lịch sử]                                            │
│ Bước [Tất cả ▾] · Trạng thái [Tất cả ▾] · Lý do [Tất cả ▾]                               │
│ Khách       Nguồn             Bước   Trạng thái / Lý do                      Mốc vào     │
│ Ngọc Anh    Lịch hẹn          1      Đang chạy                               01/12 09:00 │
│ Khách #ab12 Sinh nhật 2026    1      Hoàn thành                              01/12 08:00 │
│ Khách #cd34 Khách mới         2      Đã dừng · Khách đã trả lời               01/12 10:00 │
│ Khách #ef56 Vào segment       1      Đã dừng · Khách không còn trong nhóm     01/12 11:00 │
│ Khách #ab34 Tái kích hoạt     1      Đã dừng · Khách đã có lịch mới           01/12 12:00 │
│ [Tải thêm]                                                                             │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

9. Mỗi hàng là một lượt của khách, tên chỉ khi `customer.view` phủ khách; thiếu thì “Khách #ab12” (4 ký tự đầu id). Trạng thái `active|completed|stopped` tương ứng Đang chạy / Hoàn thành / Đã dừng; lý do dùng nguyên nhãn §7.7/§7.9, không hiện lượt mốc nền `excluded/baseline`. Lọc theo bước hiện tại, trạng thái và lý do; bấm bước mở Người nhận đã lọc bước đó. Khác demo: tab Lượt theo US-CMP-21. Mobile 390 px: mỗi lượt một thẻ, nguồn/bước/mốc vào xuống dòng, bộ lọc trong sheet; dòng ≤ 40 cột.

## S7: Trạng thái, thông báo, quyền

- Rỗng: “Chưa có campaign loại này.”; lượt rỗng: “Chưa có lượt tham gia.”; báo cáo rỗng: “Không có dữ liệu trong khoảng ngày này.” Đang tải: skeleton thẻ/sơ đồ/bảng; lỗi: “Không tải được dữ liệu. [Thử lại]”, giữ bộ lọc. Kênh rớt: dải tự tạm dừng như S6; thiếu tài khoản: `CAMPAIGN_CHANNEL_UNAVAILABLE` → “Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này.”, liên kết Kết nối Zalo theo `channel.view`.
- `campaign_ending`: “Campaign sắp kết thúc sau 3 ngày”, một lần cho mỗi `ends_at`; `campaign_ended`: “Campaign đã kết thúc”. Người nhận theo §7.6 mục 5/§7.8 mục 5, kiểm lại quyền khi gửi và mở; không thông báo theo từng lượt. Chế độ riêng tư không tên campaign trên màn hình khóa, payload chỉ id + mã.
- Nút/menu ẩn theo `permissions.md` §7.6/§7.8; báo cáo, lượt, người nhận qua phạm vi campaign cha: `campaign.create` hoặc `campaign.approve` phủ cơ sở; `report.view` không đủ. Thiếu quyền chức năng → 403; ngoài phạm vi/tenant khác hoặc mất quyền khi mở thông báo → 404. Không có quyền xem khách thì tên thay mã, SĐT luôn che. Khác demo: các trạng thái/quyền theo story và Q-65 (1a).

Mobile 390 px, ví dụ thẻ và thời hạn (≤ 40 cột; không cuộn ngang nội dung):

```text
+--------------------------------------+
| Sau Peel · Theo sự kiện              |
| Hoàn thành Peel · sau 1 ngày         |
| Kết thúc 25/02 · còn 86 ngày         |
| Đã gửi 20 · Lỗi 0 · Đang chờ 5       |
| Đã trả lời 2 · Lịch phát sinh 1      |
| Ngày kết thúc [25/02/2027]           |
| [Xem chi tiết]                       |
+--------------------------------------+
```

## S15: chọn Zalo cho campaign

Nguồn: (ADR 0003; story US-CMP-29, US-CMP-30; task S15-08). Chọn "tài khoản Zalo `active` của cơ sở" ở bước 1 đúng tới S15-08; từ S15-08 chọn Zalo ở bước Đối tượng.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Tạo campaign chăm sóc · Bước 2: Đối tượng                                    │
├──────────────────────────────────────────────────────────────────────────────┤
│ Gửi qua Zalo                                                            [1]  │
│ [x] Spa Hoa Mai Q1        dùng ở Q.1, Q.3                                    │
│ [x] Spa Hoa Mai Q3        dùng ở Q.3, Thủ Đức                                │
│ [ ] Spa Hoa Mai Thủ Đức   dùng ở Thủ Đức                                     │
│                                                                              │
│ Segment [Khách ngủ đông 60 ngày ▾]                                      [2]  │
│ Ước tính 312 khách · Mỗi khách nhận tối đa 1 lần, qua Zalo khách chat   [3]  │
│ gần nhất · 18 khách không có hội thoại trên Zalo đã chọn sẽ bị bỏ qua        │
│                                             [Quay lại]  [Tiếp tục →]         │
└──────────────────────────────────────────────────────────────────────────────┘
```

1. Danh sách tick nhiều Zalo, mỗi dòng kèm các cơ sở đang dùng Zalo đó. Chủ sở hữu thấy mọi Zalo `active`; Quản lý chỉ Zalo thuộc danh sách các cơ sở trong phạm vi `campaign.create` (Q1 của ADR 0003, chờ chủ dự án).
2. Đối tượng = khách trong phạm vi `customer.view` của người tạo (Quản lý: toàn spa, A13); nhóm Zalo không là đích.
3. Dòng ước tính ghi "Mỗi khách nhận tối đa 1 lần, qua Zalo khách chat gần nhất": hội thoại 1-1 gần nhất trên các Zalo đã chọn; không có hội thoại → bỏ qua `no_thread` (M11). Quy tắc bảo vệ giữ như S6/S7 (khung giờ, tần suất, opt-out, khách đang chat/24h, hạn mức theo Zalo, khách chưa kết bạn 3/giờ và 25/ngày, tự tạm dừng). Trigger `new_customer` (US-CMP-30) nhận khách có hội thoại 1-1 trên một Zalo đã chọn.

### Biến thể theo quyền

| Role | Thấy | Thao tác |
| --- | --- | --- |
| Chủ sở hữu | mọi Zalo `active` của spa | tick một hoặc nhiều Zalo, tạo campaign |
| Quản lý | Zalo thuộc danh sách các cơ sở trong phạm vi `campaign.create` (Q1) | tick trong danh sách đó; Zalo ngoài danh sách không hiện, server từ chối nếu gửi id |
| Sale | không có menu Campaign | không |
