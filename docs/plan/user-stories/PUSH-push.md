# PUSH — PWA, Web Push, onboarding cài đặt, giờ im lặng

Brief: §6 (bước 6 luồng nhận, bảng "Push notification trên PWA", yêu cầu triển khai push), §13 (push < 5 giây) · Phase: 1 · Sprint: S3 · Trạng thái: nháp · Cập nhật: 2026-11-08

Quy ước chung: khung PWA + Service Worker + VAPID đã có từ S0-11 (`apps/web/app/push-check`, `apps/web/lib/push-support.ts`, `apps/api/src/modules/push/push-payload.ts`, `dev-push.service.ts` chỉ chạy ở development). Bài học WSM `docs/research/web-push-wsm/REPORT.md` §2 mục 1–4, 7–13 và bảng README "Bàn giao production" là **yêu cầu bắt buộc**. Push chỉ gửi tới user **đang** có quyền xem đối tượng (bất biến 2), tính bằng **cùng** hàm phạm vi với API và realtime (`apps/api/src/modules/chat/conversation-scope.ts`), lọc ngay lúc gửi. Payload không có URL; Service Worker tự dựng đường mở từ `kind` (danh sách trắng) + id UUID. Không log endpoint, khóa subscription, nội dung tin, tên khách, SĐT. Test giả lập `web-push` và API trình duyệt, không gọi dịch vụ push thật (bất biến 10).

Loại thông báo (`kind`) S3: `message` (tin khách mới), `queue` (khách lạ vào hàng chờ), `mention`, `assigned` (được giao khách), `sla`; giữ `diagnostic` cho trang kiểm tra.

## US-PUSH-01: Hướng dẫn cài PWA và bật thông báo theo nền tảng

**Là** Sale, **tôi muốn** được hướng dẫn cài app lên màn hình chính và bật thông báo đúng với điện thoại của mình, **để** nhận tin khách khi không mở app.

**Tiêu chí nghiệm thu**
- [ ] Sau đăng nhập lần đầu trên một thiết bị chưa đăng ký push, hiện màn "Bật thông báo" theo nền tảng dò được (`push-support.ts`): Android (Chrome, Edge, Samsung Internet): bấm cho phép; iOS/iPadOS ≥ 16.4 chưa cài: hướng dẫn từng bước "Chia sẻ → Thêm vào Màn hình chính" rồi mở từ màn hình chính, **không** xin quyền khi chưa cài; iOS < 16.4 hoặc trình duyệt không hỗ trợ: báo không nhận được push; desktop: bấm cho phép.
- [ ] Chỉ xin quyền thông báo sau thao tác bấm của người dùng (không tự bật hộp xin quyền khi tải trang).
- [ ] Người dùng bỏ qua được và mở lại từ Cài đặt → Thông báo; quyền bị chặn → hướng dẫn mở lại trong cài đặt trình duyệt.
- [ ] Văn bản tiếng Việt, dùng được ở màn ≤ 400 px.

**Ghi chú:** wireframe `wireframes/push-onboarding.md` (S3-01). Giới hạn iOS (có thể trễ khi tiết kiệm pin) ghi rõ trên màn hướng dẫn; đây là lý do app native ở Phase 2.
**Ưu tiên:** Must · **Ước lượng:** M

## US-PUSH-02: Đăng ký nhiều thiết bị, gỡ khi đăng xuất

**Là** nhân viên, **tôi muốn** nhận push trên cả điện thoại và máy tính ở quầy, **để** không lỡ khách.

**Tiêu chí nghiệm thu**
- [ ] Subscription lưu theo `tenant_id` + `user_id` + phiên đăng nhập, chủ sở hữu lấy từ phiên ở server (không từ body); RLS (bất biến 1).
- [ ] Tối đa 10 thiết bị mỗi user; đăng ký thứ 11 thay cái cũ nhất (WSM bài học 8).
- [ ] Đăng xuất: client hủy đăng ký push **trước** khi gọi đăng xuất (WSM bài học 9); server tách mọi subscription của phiên khi phiên bị đăng xuất, thu hồi, hết hạn, user bị khóa hoặc tenant bị tạm ngưng (test từng ca).
- [ ] Gửi lỗi `404`/`410` → xóa đúng subscription đó; lỗi tạm thời → giữ, không vòng lặp gửi lại; thân lỗi của dịch vụ push không lộ ra log.
- [ ] Endpoint chỉ nhận dịch vụ push trong danh sách cho phép (`isPushServiceEndpoint` đã có); endpoint và khóa không có trong log, audit.

**Ưu tiên:** Must · **Ước lượng:** M

## US-PUSH-03: Push tin mới chỉ cho người có quyền, không đang mở hội thoại

**Là** Sale, **tôi muốn** điện thoại báo khi khách của tôi nhắn, **để** trả lời trong vài phút.

**Tiêu chí nghiệm thu**
- [ ] Tin khách mới (`message.received`, `direction = inbound`, live) → push loại `message` tới mọi user đang xem được hội thoại đó, **trừ** user đang mở chính hội thoại đó ở một tab đang hiển thị (trạng thái có mặt báo qua Socket.IO, hết hạn sau 60 giây không báo lại).
- [ ] Người nhận tính lúc gửi bằng cùng hàm phạm vi với API; user vừa bị gỡ người phụ trách, đổi role, khóa, hay phiên bị thu hồi → không nhận (test cho ca vừa bị thu hồi, WSM bài học 13).
- [ ] Thông báo `mention`, `assigned`, `sla` theo US-INB-10, -12, -14, cùng quy tắc người nhận.
- [ ] Tin khách hiện trên điện thoại < 5 giây p95 từ lúc gateway nhận (đo với dịch vụ push giả lập, báo số đo).
- [ ] Gộp thông báo theo hội thoại bằng `tag` (Chrome tự thay); không dùng `getNotifications` trong Service Worker (WSM bài học 1).

**Ghi chú:** realtime S2-15 chỉ duyệt user đang kết nối; push cần duyệt user **có subscription** của tenant rồi lọc bằng cùng hàm phạm vi (không broadcast theo tenant).
**Ưu tiên:** Must · **Ước lượng:** L

## US-PUSH-04: Push khách lạ cho người xem hàng chờ

**Là** Sale đang trực, **tôi muốn** được báo khi có khách lạ nhắn vào Zalo của cơ sở, **để** nhắn trả lời trước và trở thành người phụ trách.

**Tiêu chí nghiệm thu**
- [ ] Tin khách vào hội thoại thuộc hàng chờ "chưa phân công" của cơ sở B → push loại `queue` tới: người có `chat.queue` ở B, người có `chat.view` ở `branch`/`all` phủ B (chủ dự án 02/11), Quản lý có `chat.assign` ở B (`permissions.md` §7.1 mục 2).
- [ ] "Đang trực" = mọi người có `chat.queue` ở cơ sở (Q-26 (a)) cho tới khi có ca làm (S5).
- [ ] Ngay khi một người được tự gán (US-INB-09), tin tiếp theo của khách đó chỉ báo cho người phụ trách và người xem theo `branch`/`all`, không còn báo cho người chỉ có `chat.queue`.
- [ ] Sale có `assigned` mà không có `chat.queue` không nhận push khách lạ.

**Ưu tiên:** Must · **Ước lượng:** M

## US-PUSH-05: Không bão thông báo, không đẩy tin lấy bù

**Là** Sale, **tôi muốn** không bị dồn hàng chục thông báo khi khách nhắn liên tục hoặc khi hệ thống vừa nối lại Zalo, **để** điện thoại không bị Chrome gắn cờ rác và tôi không tắt thông báo.

**Tiêu chí nghiệm thu**
- [ ] Chỉ tin **live**: tin vào từ đường lấy bù/đồng bộ sau khi gateway kết nối lại không sinh push (WSM bài học 3; bất biến 4, 5); thêm chặn theo tuổi tin ở server: `sent_at` cũ hơn 120 giây lúc gửi → không push (WSM bài học 2); `TTL` 300 giây.
- [ ] Cooldown theo `(người nhận, hội thoại)` ở server (mặc định 60 giây, cấu hình); tin trong cooldown không sinh push mới (thông báo có cùng `tag` vẫn là một); tra subscription trước, ghi cooldown sau (người không có subscription không bị trừ, WSM bài học 10).
- [ ] Trần tổng mỗi người nhận (mặc định 10 push / 4 phút, cấu hình) để tránh cảnh báo rác của Chrome (WSM bài học 4).
- [ ] Van tắt khẩn cấp qua env: tắt toàn bộ push hoặc đặt trần; giá trị `'0'` có nghĩa là 0, không bị thay bằng mặc định (test cho `'0'`, WSM bài học 11).
- [ ] Đếm số push gửi, số lần bấm (tỉ lệ bấm) theo tenant làm metric; không kèm dữ liệu khách.

**Ưu tiên:** Must · **Ước lượng:** M

## US-PUSH-06: Chế độ riêng tư màn hình khóa

**Là** Chủ sở hữu, **tôi muốn** bật chế độ riêng tư để thông báo không hiện tên khách và nội dung tin, **để** khách đứng cạnh nhân viên không đọc được.

**Tiêu chí nghiệm thu**
- [ ] Cài đặt tenant "Chế độ riêng tư màn hình khóa" (`tenant.settings`); đổi ghi audit `tenant.settings_changed` với `lockScreenPrivacy` (mã đã có trong danh mục audit).
- [ ] Bật: payload **không chứa** tên khách, tên người gửi, nội dung (không chỉ ẩn khi hiển thị); chữ chung "Bạn có tin nhắn mới" (bất biến 7). Tắt: nội dung theo Q-13, mọi chuỗi qua `safeText`, tên khách là SĐT thì che theo quyền của người nhận.
- [ ] Mặc định theo đề xuất Q-13 cho tới khi chủ dự án chốt.
- [ ] Không bao giờ có dữ liệu da/sức khỏe, SĐT đầy đủ hay nội dung ghi chú nội bộ trong payload, kể cả khi tắt riêng tư.

**Ghi chú:** **phụ thuộc Q-13** cho phần nội dung khi tắt riêng tư. `push-payload.ts` đã có nhánh riêng tư; chữ chung hiện là "Bạn có thông báo mới", artifact thiết kế dùng "Bạn có tin nhắn mới" (S3-15 chọn một và ghi lý do).
**Ưu tiên:** Must · **Ước lượng:** S

## US-PUSH-07: Bấm thông báo mở đúng chỗ

**Là** Sale, **tôi muốn** bấm thông báo là vào thẳng hội thoại, **để** trả lời ngay.

**Tiêu chí nghiệm thu**
- [ ] `message`, `queue`, `sla` mở `/hop-chat/<conversation_id>`; `mention` mở hội thoại và cuộn tới ghi chú; `assigned` mở hội thoại của khách. URL tự dựng từ `kind` + id đã kiểm UUID, **không** lấy từ payload (WSM bài học 5; test đã có từ S0-11 mở rộng cho kind mới).
- [ ] App đang mở ở tab khác → lấy nét tab đó và chuyển trang, không mở tab mới.
- [ ] Hội thoại đã ngoài phạm vi lúc bấm → trang "Không tìm thấy hội thoại" (404), không lộ nội dung.
- [ ] Bấm ghi nhận một lần "đã bấm" cho metric tỉ lệ bấm (không ghi nội dung).

**Ưu tiên:** Must · **Ước lượng:** S

## US-PUSH-08: Giờ im lặng cá nhân

**Là** KTV, **tôi muốn** đặt giờ không nhận push (ví dụ ngoài giờ làm), **để** nghỉ ngơi.

**Tiêu chí nghiệm thu**
- [ ] Mỗi user đặt bật/tắt push và khung giờ im lặng theo `Asia/Ho_Chi_Minh` (có thể qua nửa đêm); mặc định theo Q-06.
- [ ] Trong giờ im lặng: không gửi push (thông báo trong app vẫn có); hết giờ im lặng **không** gửi bù loạt push cũ.
- [ ] Brief §6 "giờ im lặng theo ca làm": S3 dùng khung giờ tự đặt; S5 thêm lựa chọn "theo ca làm" mà không đổi cách lưu.

**Ghi chú:** **phụ thuộc Q-06** cho giá trị mặc định.
**Ưu tiên:** Should · **Ước lượng:** S

## US-PUSH-09: Trang kiểm tra push cho người dùng thật

**Là** nhân viên, **tôi muốn** tự kiểm tra thiết bị của mình có nhận push không, **để** biết đã cài đúng.

**Tiêu chí nghiệm thu**
- [ ] Cài đặt → Thông báo: trạng thái thiết bị này (đã đăng ký / chưa / bị chặn / không hỗ trợ), danh sách thiết bị của tôi (tên trình duyệt + ngày đăng ký, gỡ được), nút "Gửi thông báo thử" chỉ gửi tới **chính** thiết bị của tôi, cooldown 30 giây, loại `diagnostic`.
- [ ] Endpoint dev `/api/dev/push/*` của S0-11 vẫn chỉ ở development; bản thật không dùng lại handle dev.

**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S3

- FCM/APNs, app native: Phase 2. Push cho khách hàng: không có ở Phase 1.
- Bật push production: cần Q-11 (người giữ khóa VAPID) và Q-03/Q-04 hạ tầng; S3 chỉ ghi runbook.
- Push nhắc lịch hẹn: S5 (cùng kênh, thêm `kind`).

## Câu hỏi mở

- Q-06 (giờ im lặng mặc định), Q-11 (khóa VAPID), Q-12 (thử trên thiết bị thật, tùy chọn), Q-13 (nội dung khi tắt riêng tư) trong `open-questions.md`; Q-26 đã chốt (a).
