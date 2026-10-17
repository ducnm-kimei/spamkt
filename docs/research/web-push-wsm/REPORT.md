# Web Push: kết quả đã kiểm chứng ở WorkshopMan (WSM / Workshop Connect)

Nguồn: dự án `workshopman-ai-workspace`, kế hoạch `plans/260917-0847-web-push-wsc/` (PoC + 7 phase, chạy production) và `plans/260921-1510-wsm-push-notification/` (mở rộng sang thông báo WSM). Tổng hợp vào spamkt ngày 2026-10-17 để S0-11 **không làm lại spike**, giống cách `docs/research/zca-spike/` thay cho spike Zalo.

Code tham khảo (chép nguyên, chỉ để đọc, không build, không import): `ref/sw.js`, `ref/push-support.ts`, `ref/use-wsc-push.ts`. Code đó dùng React + RTK Query và tên miền WSM; khi chuyển sang spamkt phải viết lại theo stack và bất biến ở `CLAUDE.md`.

## 1. Cổng trên thiết bị thật: 8/8 đạt (2026-09-17/18)

| Cổng | Tiêu chí | Kết quả |
| --- | --- | --- |
| G0 | Bàn giao khóa VAPID (người giữ, nơi cất) | Đạt |
| G1 | Cài lên màn hình chính, mở ở chế độ `standalone` (iPhone 14 Pro, iOS 27) | Đạt |
| G2 | `requestPermission()` trả `granted` | Đạt |
| G3 | `subscribe` trả endpoint `web.push.apple.com` | Đạt |
| G4 | App đóng + máy khóa vẫn rung, hiện đúng chữ | Đạt |
| G5 | Bấm thông báo mở lại đúng app | Đạt |
| G6 | Lặp G1–G5 trên Android Chrome (endpoint FCM) | Đạt |
| G7 | Từ server production gọi tới được Apple và FCM | Đạt |

Sau PoC, tính năng đã chạy production cho tin Zalo đến (Workshop Connect), rồi mở rộng sang thông báo nghiệp vụ WSM.

## 2. Số đo và bài học phải mang sang spamkt

1. **iOS không gộp thông báo.** `tag` + `renotify`, hay `getNotifications({tag})` + `close()` trong Service Worker, đều không gộp được: gửi 5 thì hiện 5. **Chống bão phải làm ở server** (cooldown theo người nhận + hội thoại); không có lớp dự phòng ở client. Đừng viết đoạn `getNotifications` trong SW: trên iOS nó vô dụng, còn trên Chrome thì `tag` đã tự thay.
2. **Apple không tôn trọng `TTL: 0`.** Tin vẫn tới sau khi máy có mạng lại. Mất mạng ngắn không làm mất thông báo, nhưng **không dùng `TTL` để bỏ tin cũ được**: server phải tự chặn theo tuổi tin (WSM: `MAX_AGE` 120 s). `TTL` 300 s là hợp lý.
3. **Không bắn push từ đường đồng bộ/lấy bù.** Ở WSM, cắm push vào chỗ lưu tin sẽ gây bão mỗi lần kết nối lại (lấy bù phát lại tin cũ). Chỉ đẩy cho tin **live**, kèm chặn theo tuổi tin. Với spamkt: tin lấy bù sau khi gateway kết nối lại (bất biến 4, 5) **không** được đẩy push hàng loạt.
4. **Android/Chrome có thể đánh dấu thông báo là rác, và server không biết.** Bắn 16 thông báo trong khoảng 4 phút mà người dùng không bấm thì Chrome hiện cảnh báo "thông báo rác" và mời hủy đăng ký. `web-push` vẫn trả `201`, không có `410`. Vì vậy cooldown là **hạn mức giao**, không chỉ để đỡ phiền. Cần theo dõi tỉ lệ bấm, và khi test trên máy thật thì không bắn dồn dập.
5. **Đường mở khi bấm không lấy từ payload.** `notificationclick` tự dựng URL từ id đã ép kiểu; khóa loại thông báo so với danh sách trắng. Payload giả không thể trỏ người dùng sang nguồn khác.
6. **Nội dung trên màn hình khóa.** Bản đầu đóng cứng chữ trong SW ("Có tin nhắn mới"); về sau chủ sản phẩm cho hiện tên người gửi + nội dung, qua `safeText()` (bắt buộc là chuỗi, gộp khoảng trắng, cắt độ dài). spamkt: hiện nội dung chỉ khi tenant **không** bật chế độ riêng tư (bất biến 7).
7. **Khóa VAPID mất là không phục hồi được.** Cặp khóa mới làm chết mọi subscription; trên iOS nhân viên phải cài lại PWA rồi cấp quyền lại. Mỗi môi trường một cặp; sinh trên chính server; không gửi qua chat/AI; cần người giữ và bản sao lưu. Runbook gốc: `docs/runbooks/vapid-key-management.md` của WSM.
8. **Xóa subscription khi gửi lỗi `404`/`410`.** Giới hạn số thiết bị mỗi tài khoản (WSM: 10).
9. **Hủy đăng ký trước khi đăng xuất.** Server xác định chủ subscription bằng access token hiện tại; token hết hạn thì lời gọi bị từ chối và hàng vẫn còn trong DB.
10. **Người nhận không có subscription thì không bị trừ cooldown.** Kiểm subscription trước, ghi cooldown sau.
11. **Van tắt khẩn cấp qua env phải chạy với giá trị `0`.** Lỗi đã gặp ở WSM: `Number(v) || DEFAULT` biến `0` thành giá trị mặc định. Kiểm `undefined`/rỗng một cách tường minh, và có test cho trường hợp `'0'`.
12. **iOS chỉ nhận push khi đã "Thêm vào Màn hình chính"** (iOS ≥ 16.4). Cần màn hướng dẫn cài PWA (`push-support.ts` dò khả năng hỗ trợ theo nền tảng).
13. **Phân quyền người nhận.** WSM có lỗi P1: join phân công không lọc bản ghi đã xóa mềm, nên nhân viên đã bị thu hồi vẫn nhận được. spamkt: người nhận = user **đang** có quyền xem hội thoại (bất biến 2), lọc ở server ngay lúc gửi, và có test cho trường hợp vừa bị thu hồi quyền.

## 3. Còn chưa đo

- Android có gộp theo `tag` không: phép đo bị hỏng giữa chừng do cảnh báo rác. Thiết kế không phụ thuộc vào kết quả này (iOS chắc chắn không gộp).
- APNs giữ tin bao lâu khi máy mất mạng nhiều giờ (mới đo khoảng 2 phút).

## 4. Hệ quả cho kế hoạch spamkt

- S0-11 đổi từ "spike" sang **dựng khung PWA + Web Push theo mẫu đã chạy**: không còn bước chủ dự án phải xác nhận trên iPhone/Android.
- Cổng S0 ở `sprint-plan.md` không còn phụ thuộc spike push.
- Mục 1–4 và 7–13 là đầu vào bắt buộc cho module PUSH ở S3 (người nhận theo quyền, cooldown, tuổi tin, không đẩy tin lấy bù, chế độ riêng tư).
