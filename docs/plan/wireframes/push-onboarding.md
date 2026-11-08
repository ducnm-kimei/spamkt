# Onboarding push: cài PWA, bật thông báo, Cài đặt → Thông báo

Mục đích: giúp nhân viên cài app lên màn hình chính và bật Web Push đúng với thiết bị, quản lý thiết bị và loại thông báo, tự kiểm tra thiết bị nhận được push. Vai trò: mọi nhân viên đăng nhập (push chỉ gửi tới người đang xem được hội thoại, `permissions.md` §7.1 mục 2c, 2g); chế độ riêng tư của tenant: `tenant.settings` (Chủ sở hữu). Story: US-PUSH-01…09. Dữ liệu: `erd.md` mục 12 (`push_subscriptions`, `user_notification_settings`, `tenants.settings`). Bài học bắt buộc: `docs/research/web-push-wsm/REPORT.md` §2, README "Bàn giao production". Mobile-first (≤ 400 px); desktop dùng cùng nội dung trong hộp thoại giữa màn hoặc thẻ Cài đặt.

**Chuẩn hình ảnh:** `docs/design/demo/src/pages/Management.tsx` (`Settings` tab "Thông báo": "Nhận thông báo tin nhắn mới", "Chế độ riêng tư màn hình khóa", ô xem trước, "Gửi thông báo thử"); task S3-19. Khung app: `app-shell.md`. Hướng dẫn trên mobile là bottom sheet, trên desktop là hộp thoại. **Không lấy từ demo** (`reports/ui-demo-gap.md` mục C): ô xem trước "Tên khách: nội dung" khi tắt riêng tư (Q-13 còn mở), đổi riêng tư không kiểm quyền ở server.

Màn nào hiện do `detectPushSupport` (`apps/web/lib/push-support.ts`) quyết: `ok` → [1], [3] hoặc [4] theo nền tảng; `ios_needs_install` → [2]; `denied` → [5]; `unsupported`, `insecure` → [6]. Hiện sau đăng nhập lần đầu trên thiết bị chưa có subscription; bấm "Để sau" thì không tự hiện lại, mở lại ở Cài đặt → Thông báo.

## Bật thông báo theo nền tảng (mobile ≤ 40 ký tự)

```
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ [1] Android · Bật thông báo         │  │ [2] iPhone/iPad · Cài app trước     │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ Nhận tin khách ngay cả khi không    │  │ iPhone chỉ nhận thông báo khi app   │
│ mở app. Trình duyệt sẽ hỏi quyền    │  │ ở Màn hình chính (iOS 16.4 trở lên).│
│ sau khi bạn bấm nút dưới.           │  │ 1. Bấm Chia sẻ ở thanh Safari       │
│                                     │  │ 2. Chọn "Thêm vào MH chính"         │
│ [Bật thông báo]        [Để sau]     │  │ 3. Mở app từ biểu tượng mới         │
│ Đổi lại ở Cài đặt → Thông báo.      │  │ ⚠ iPhone có thể báo trễ khi tiết    │
└─────────────────────────────────────┘  │ kiệm pin.                           │
                                         │ [Đã hiểu]              [Để sau]     │
                                         └─────────────────────────────────────┘
```

```
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ [3] iPhone/iPad · Đã cài app        │  │ [4] Máy tính · Bật thông báo        │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ App đã ở Màn hình chính. Bấm để     │  │ Máy ở quầy báo tin khách khi trình  │
│ iPhone hỏi quyền thông báo.         │  │ duyệt đang chạy, kể cả khi không    │
│                                     │  │ mở tab app.                         │
│ [Bật thông báo]        [Để sau]     │  │                                     │
│ ⚠ Có thể trễ khi tiết kiệm pin.     │  │ [Bật thông báo]        [Để sau]     │
└─────────────────────────────────────┘  └─────────────────────────────────────┘
```

```
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ [5] Thông báo đang bị chặn          │  │ [6] Chưa nhận được thông báo        │
├─────────────────────────────────────┤  ├─────────────────────────────────────┤
│ Bạn đã chặn thông báo cho trang     │  │ Trình duyệt này không hỗ trợ thông  │
│ này. Cách mở lại:                   │  │ báo đẩy (iOS dưới 16.4, trình duyệt │
│ Android: ⋮ → Cài đặt trang →        │  │ trong app Zalo/Facebook…). Hãy mở   │
│   Thông báo → Cho phép.             │  │ bằng Chrome, Edge, Samsung Internet │
│ iPhone: Cài đặt → Thông báo →       │  │ hoặc cập nhật iOS. Tin vẫn hiện     │
│   (tên app) → Cho phép.             │  │ trong hộp chat khi mở app.          │
│ Máy tính: ổ khóa cạnh địa chỉ →     │  │ [Đóng]                              │
│   Thông báo → Cho phép.             │  └─────────────────────────────────────┘
│ [Kiểm tra lại]          [Để sau]    │
└─────────────────────────────────────┘
```

1. Android (Chrome, Edge, Samsung Internet): chỉ gọi `Notification.requestPermission()` **sau** khi bấm "Bật thông báo", không tự xin khi tải trang (US-PUSH-01). Cho phép → `pushManager.subscribe` với khóa VAPID → API lưu subscription theo phiên ở server (US-PUSH-02). Từ chối → [5].
2. iOS/iPadOS ≥ 16.4 mở trong Safari, chưa cài: không xin quyền (API không có trước khi cài, WSM bài học 12); hướng dẫn từng bước, ghi rõ giới hạn có thể trễ khi tiết kiệm pin (lý do app native ở Phase 2). "Đã hiểu" đóng sheet; mở app từ màn hình chính sẽ thấy [3].
3. iOS đã cài (chế độ `standalone`): như [1].
4. Desktop: hộp thoại giữa màn, như [1].
5. Quyền bị chặn: hướng dẫn mở lại theo trình duyệt; "Kiểm tra lại" đọc lại `Notification.permission`, không xin lại quyền.
6. Không hỗ trợ: iOS dưới 16.4, trình duyệt trong app khác, thiếu Service Worker/PushManager; `insecure` (không HTTPS, chỉ gặp ở dev ngoài `*.localhost`) dùng cùng màn với câu "Trang chưa chạy HTTPS".

## Cài đặt → Thông báo và màn hình khóa

```
┌─────────────────────────────────────┐  ┌─────────────────────────────────────┐
│ ← Cài đặt · Thông báo               │  │ [13] Riêng tư bật (mặc định)        │
├─────────────────────────────────────┤  │ 9:41                                │
│ [7] Thiết bị này: ● Đã bật          │  │ ┌─────────────────────────────────┐ │
│ Nhận thông báo đẩy           [Bật]  │  │ │ Spa Hoa Sen · bây giờ           │ │
├─────────────────────────────────────┤  │ │ Bạn có tin nhắn mới             │ │
│ [8] Loại thông báo                  │  │ └─────────────────────────────────┘ │
│ Tin khách mới                [Bật]  │  ├─────────────────────────────────────┤
│ Khách lạ trong hàng chờ      [Bật]  │  │ [14] Riêng tư tắt (Q-13 (b))        │
│ Được nhắc trong ghi chú      [Bật]  │  │ ┌─────────────────────────────────┐ │
│ Được giao khách              [Bật]  │  │ │ Chị Thu Hà · bây giờ            │ │
│ Quá hạn trả lời              [Bật]  │  │ │ Tin nhắn mới                    │ │
├─────────────────────────────────────┤  │ └─────────────────────────────────┘ │
│ [9] Giờ im lặng              [Tắt]  │  │ ┌─────────────────────────────────┐ │
│ Từ [22:00] đến [07:00] (qua đêm)    │  │ │ 0912 xxx 678 · 2 phút trước     │ │
│ ○ Theo ca làm (S5, xám)             │  │ │ Tin nhắn mới                    │ │
├─────────────────────────────────────┤  │ └─────────────────────────────────┘ │
│ [10] Thiết bị của tôi               │  └─────────────────────────────────────┘
│ Chrome · Android (máy này)          │
│ Lần cuối nhận 08/11 9:40     [Gỡ]   │
│ Safari · iPhone (đã cài)            │
│ Lần cuối nhận 07/11 18:02    [Gỡ]   │
├─────────────────────────────────────┤
│ [11] [Gửi thông báo thử]            │
├─────────────────────────────────────┤
│ [12] Riêng tư màn hình khóa  [Bật]  │
│ Áp cho toàn spa · Chủ sở hữu        │
│ Xem trước:                          │
│ ┌─────────────────────────────────┐ │
│ │ Spa Hoa Sen · bây giờ           │ │
│ │ Bạn có tin nhắn mới             │ │
│ └─────────────────────────────────┘ │
└─────────────────────────────────────┘
```

7. Trạng thái thiết bị này: "Đã bật", "Chưa bật [Bật thông báo]", "Bị chặn" (mở [5]), "Không hỗ trợ" (mở [6]). Công tắc "Nhận thông báo đẩy" là `push_enabled` của user (mọi thiết bị); tắt thì vẫn có thông báo trong app (chuông).
8. Bật/tắt theo loại: `message`, `queue`, `mention`, `assigned`, `sla` (`kinds_disabled`). Chỉ hiện loại áp dụng cho người dùng: "Khách lạ trong hàng chờ" khi có `chat.queue` hoặc `chat.view` `branch`/`all`; "Quá hạn trả lời" cho người có thể là người phụ trách hoặc có `chat.assign`.
9. Giờ im lặng cá nhân (US-PUSH-08): mặc định **tắt** (theo đề xuất mặc định Q-06, chưa chốt); giờ `Asia/Ho_Chi_Minh`, qua nửa đêm được; giờ bắt đầu và kết thúc không trùng nhau. Trong giờ im lặng không gửi push, hết giờ không gửi bù. "Theo ca làm" hiện xám kèm chú thích "Có ở S5".
10. Thiết bị của tôi (US-PUSH-02, -09): nhãn thiết bị (server suy từ User-Agent), "Lần cuối nhận" (`last_success_at`, chưa có thì "Chưa nhận lần nào"), nút "Gỡ" (hỏi xác nhận; gỡ máy này cũng hủy đăng ký trong trình duyệt). Tối đa 10 thiết bị: đăng ký thứ 11 thay cái cũ nhất. Không hiện endpoint hay khóa.
11. "Gửi thông báo thử" (US-PUSH-09): loại `diagnostic`, chỉ tới **chính** thiết bị đang dùng; cooldown 30 giây (nút xám kèm đếm ngược); kết quả "Đã gửi, kiểm tra thông báo trên máy" hoặc lỗi ở mục dưới.
12. Riêng tư màn hình khóa (US-PUSH-06): công tắc của tenant, chỉ người có `tenant.settings` đổi được (người khác thấy trạng thái, công tắc khóa, câu "Chủ sở hữu quản lý"); mặc định **bật** (theo đề xuất mặc định Q-13, chưa chốt); đổi ghi audit `tenant.settings_changed`. Ô xem trước theo trạng thái hiện tại.
13. Riêng tư bật: payload không có tên khách, tên người gửi, nội dung; tiêu đề là tên app, thân là chữ chung "Bạn có tin nhắn mới" (S3-15 chốt chữ cuối, `push-payload.ts` hiện dùng "Bạn có thông báo mới").
14. Riêng tư tắt (theo đề xuất mặc định Q-13 (b), chưa chốt): tên khách + "Tin nhắn mới", **không** nội dung; tên là SĐT thì che theo quyền người nhận. Không bao giờ có dữ liệu da/sức khỏe, SĐT đầy đủ hay ghi chú nội bộ. Thông báo cùng hội thoại dùng chung `tag`; bấm mở đúng hội thoại (US-PUSH-07), mất quyền → "Bạn không còn xem được hội thoại này" (`inbox.md` chú thích 34).

Desktop: thẻ "Thông báo" trong Cài đặt dạng tab, hai cột (trái [7]–[10], phải [11]–[12] + xem trước); mobile như trên.

## Trạng thái đang tải, lỗi

- Đang đăng ký: nút "Đang bật…" khóa; lỗi đăng ký: "Chưa bật được thông báo. [Thử lại]" (không hiện thân lỗi của dịch vụ push).
- Máy chủ chưa cấu hình khóa VAPID: "Thông báo chưa sẵn sàng trên hệ thống này." (ẩn nút bật).
- Gửi thử lỗi: "Không gửi được tới thiết bị này. Hãy gỡ và bật lại."; thiết bị đã bị dịch vụ push hủy (404/410) thì biến khỏi danh sách.
- Gỡ thiết bị hoặc lưu cài đặt lỗi: "Không lưu được. [Thử lại]", công tắc trở về giá trị cũ.
- Đăng xuất: hủy đăng ký push trong trình duyệt **trước** khi gọi đăng xuất (WSM bài học 9).

## Biến thể theo quyền

| Người dùng | Loại thông báo hiện ở [8] | Riêng tư [12] |
| --- | --- | --- |
| Chủ sở hữu | đủ 5 loại | đổi được |
| Quản lý | đủ 5 loại (trong cơ sở) | chỉ xem |
| Bác sỹ (`chat.view` `all`) | đủ 5 loại | chỉ xem |
| Sale (`assigned` + `chat.queue`) | đủ 5 loại (khách mình, hàng chờ cơ sở) | chỉ xem |
| KTV (`assigned`) | tin khách mới, được nhắc, được giao, quá hạn | chỉ xem |
