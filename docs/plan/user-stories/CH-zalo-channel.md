# CH — Kết nối tài khoản Zalo, phiên, sức khỏe kết nối

Brief: §3, §4 (quy tắc Zalo), §6 (đảm bảo không mất tin, bảng sức khỏe kết nối), §13 · Phase: 1 · Sprint: S2; S15 (US-CH-08…10) · Trạng thái: chờ duyệt · Cập nhật: 2026-11-02

Quy ước chung: kênh Phase 1 là `zalo_personal` (zca-js, chỉ trong `apps/zalo-gateway`, ADR 0001); lõi chỉ biết `MessagingChannel` (`packages/shared/src/messaging.ts`), `zalo_oa` chừa sẵn. Mỗi cơ sở kết nối **đúng 1** tài khoản Zalo của spa, giới hạn bằng cấu hình; schema giữ quan hệ cơ sở 1–n tài khoản (brief §4). Quyền `channel.connect` chỉ thuộc Chủ sở hữu, không cấp được cho role khác (`permissions.md` §3.4, đã ép bằng trigger từ S1-05). Phiên Zalo (cookie + imei + user agent) lưu `channel_accounts.session_enc` (AES-256-GCM qua `platform/crypto`, khóa theo tenant), chỉ giải mã trong gateway, không bao giờ trả qua API hay ghi log. Test và agent dùng `FakeChannel`, không đăng nhập Zalo thật (bất biến 10). Trạng thái phiên theo ADR 0001: `qr_required`, `connecting`, `connected`, `disconnected`, `taken_over`, `blocked`.

## US-CH-01: Kết nối tài khoản Zalo cho một cơ sở bằng QR

**Là** Chủ sở hữu, **tôi muốn** kết nối tài khoản Zalo của một cơ sở bằng cách quét mã QR trên trang quản lý, **để** tin khách nhắn vào Zalo của cơ sở về hộp chat của hệ thống.

**Tiêu chí nghiệm thu**
- [ ] Given Chủ sở hữu ở trang "Kênh Zalo" When chọn một cơ sở chưa có tài khoản và bấm "Kết nối" Then hệ thống tạo tài khoản kênh ở trạng thái `qr_required` và hiện mã QR trong ≤ 10 giây (với `FakeChannel` trong test).
- [ ] Given mã QR đang hiện When quét bằng app Zalo trên điện thoại và xác nhận Then trạng thái chuyển `connecting` → `connected` trên màn hình mà không cần tải lại trang; tên Zalo của tài khoản hiện bên cạnh cơ sở.
- [ ] Given mã QR hết hạn (theo Zalo) Then màn hình báo "Mã QR đã hết hạn" và có nút "Tạo mã mới"; mã cũ không còn lấy được qua API.
- [ ] Given cơ sở đã có đủ số tài khoản cho phép (mặc định 1, cấu hình) When bấm "Kết nối" Then 409 `CHANNEL_ACCOUNT_LIMIT`, không tạo gì.
- [ ] Given user không phải Chủ sở hữu (kể cả Quản lý có `user.manage`, `role.manage`) When gọi API kết nối hoặc lấy QR Then 403 `PERMISSION_DENIED`; cơ sở của tenant khác → 404.
- [ ] Mã QR chỉ đi qua kho tạm có hạn (Redis, TTL ≤ thời hạn của mã), không lưu DB, không ghi log; phản hồi API có `Cache-Control: no-store`.
- [ ] Audit `channel.connected` (ai, cơ sở, tài khoản kênh) ghi cùng transaction với thao tác tạo tài khoản kênh.

**Ghi chú:** quyền `channel.connect` (`all`). Không có đường nào để nhân viên thêm Zalo cá nhân. Màn hình nhắc quy định vận hành: không mở Zalo Web bằng tài khoản đã kết nối; Zalo PC dùng song song được (Q-08, 07/11). Lịch sử chat chỉ có từ lúc kết nối (giới hạn của Zalo, ADR 0001): màn hình nói rõ điều này trước khi quét.
**Ưu tiên:** Must · **Ước lượng:** L

## US-CH-02: Phiên được lưu mã hóa, tự đăng nhập lại

**Là** Chủ sở hữu, **tôi muốn** hệ thống tự giữ phiên Zalo qua các lần khởi động lại server, **để** không phải quét QR lại mỗi khi hệ thống cập nhật.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản đã `connected` When gateway (hoặc tiến trình con của tài khoản) khởi động lại Then đăng nhập lại bằng phiên đã lưu, về `connected` không qua `qr_required` (test với `FakeChannel` + giả lập tiến trình con).
- [ ] Phiên lưu ở `channel_accounts.session_enc`, mã hóa AES-256-GCM bằng khóa của tenant (AAD gắn tenant + tài khoản kênh); đọc cột này bằng `spa_app` từ API không trả về giá trị nào qua bất kỳ endpoint nào (test).
- [ ] Phiên được truyền từ tiến trình giám sát sang tiến trình con qua IPC, không qua argv, biến môi trường, file hay Redis (test).
- [ ] Log của gateway, worker và API không chứa cookie, imei, token (test bắt log).
- [ ] Given tenant bị tạm ngưng Then listener vẫn chạy và tin vẫn được lưu (Q-19 (a)).

**Ghi chú:** dữ liệu nhạy cảm (bất biến 7). Thay thế volume `zalodata` và `ZALO_ACCOUNTS` của S0-10 ở môi trường không phải dev. Cách gateway biết danh sách tài khoản cần chạy trên mọi tenant: Q-21.
**Ưu tiên:** Must · **Ước lượng:** L

## US-CH-03: Tự phục hồi phiên và lấy bù tin

**Là** Chủ sở hữu, **tôi muốn** phiên Zalo tự nối lại khi mạng chập chờn hoặc Zalo đóng kết nối, **để** không mất tin của khách.

**Tiêu chí nghiệm thu**
- [ ] Given listener đóng bất thường (`1006`) hoặc lần dò sống 60 giây không có phản hồi trong 20 giây Then tiến trình con của **riêng** tài khoản đó thoát và được khởi động lại sau 10 giây, backoff gấp đôi tới 5 phút; các tài khoản khác và API không bị ảnh hưởng (test).
- [ ] Given đã khởi động lại quá 10 lần trong 1 giờ Then dừng, trạng thái `blocked`, lý do `restart_budget_exhausted`.
- [ ] Given mã đóng `3000`/`3003` (phiên bị chiếm, ví dụ ai đó mở Zalo Web) Then **không** khởi động lại; trạng thái `taken_over`; chỉ Chủ sở hữu kết nối lại được bằng QR (US-CH-04).
- [ ] Given vừa `connected` (lần đầu hoặc sau khi nối lại) Then gateway lấy bù lịch sử gần đây vào cùng luồng sự kiện; tin đã có không bị lưu trùng (US-INB-01).
- [ ] Trạng thái `connected` chỉ báo khi lần dò gần nhất có phản hồi; `lastProbeAt` hiện trên bảng sức khỏe (US-CH-06).

**Ghi chú:** đã có trong gateway từ S0-10 với cấu hình dev; S2 nối với tài khoản lấy từ DB và ghi trạng thái về `channel_accounts`. Quy tắc bắt buộc từ spike (bất biến 5).
**Ưu tiên:** Must · **Ước lượng:** M

## US-CH-04: Quét QR lại khi phiên hết hạn hoặc bị chiếm

**Là** Chủ sở hữu, **tôi muốn** quét QR lại cho tài khoản đã kết nối khi phiên rớt hẳn, **để** cơ sở nhận tin trở lại.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản ở `disconnected`, `taken_over` hoặc `blocked` When Chủ sở hữu bấm "Quét QR lại" Then phiên cũ bị xóa khỏi `session_enc`, tiến trình con khởi động ở chế độ QR, màn hình hiện mã QR như US-CH-01.
- [ ] Given đang `connected` When bấm "Quét QR lại" Then hộp thoại xác nhận "Phiên hiện tại sẽ bị ngắt"; xác nhận mới thực hiện.
- [ ] Quét QR bằng một tài khoản Zalo **khác** tài khoản đã kết nối trước đó Then hệ thống từ chối gắn (`CHANNEL_ACCOUNT_MISMATCH`), giữ trạng thái chờ QR, và hướng dẫn "gỡ rồi kết nối mới" (tránh trộn hội thoại của hai tài khoản Zalo, Q-07).
- [ ] Non-owner → 403; tài khoản kênh của cơ sở/tenant khác → 404.
- [ ] Audit `channel.rescanned` cùng transaction.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CH-05: Gỡ tài khoản Zalo

**Là** Chủ sở hữu, **tôi muốn** gỡ tài khoản Zalo khỏi một cơ sở, **để** ngừng dùng hoặc thay bằng tài khoản khác.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản kênh bất kỳ trạng thái When Chủ sở hữu gỡ (xác nhận lần hai, gõ tên cơ sở) Then tiến trình con dừng, `session_enc` bị xóa, tài khoản kênh chuyển `removed` (không xóa dòng), không nhận tin mới.
- [ ] Hội thoại và tin nhắn cũ **giữ nguyên**, vẫn xem được theo quyền, nhưng không gửi được nữa (`CHANNEL_ACCOUNT_REMOVED`).
- [ ] Tin đang chờ trong hàng đợi gửi của tài khoản chuyển `failed` với mã `channel_removed`, không gửi đi.
- [ ] Sau khi gỡ, cơ sở kết nối được tài khoản mới (US-CH-01).
- [ ] Non-owner → 403; audit `channel.removed` cùng transaction.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CH-06: Bảng sức khỏe kết nối

**Là** Chủ sở hữu (và Quản lý, theo Q-24), **tôi muốn** xem trạng thái từng tài khoản Zalo, lần nhận tin cuối và số lần rớt trong 24 giờ, **để** phát hiện sớm cơ sở đang mất tin.

**Tiêu chí nghiệm thu**
- [ ] Mỗi tài khoản kênh trong phạm vi một dòng: cơ sở, tên Zalo, trạng thái (nhãn tiếng Việt cho 6 trạng thái), lần nhận sự kiện cuối, lần dò sống thành công cuối, số lần rớt trong 24 giờ, lý do gần nhất (mã máy → nhãn), thời điểm đổi trạng thái.
- [ ] "Số lần rớt 24h" = số lần chuyển từ `connected` sang trạng thái khác trong 24 giờ trượt, tính từ lịch sử trạng thái (test với lịch sử dựng sẵn).
- [ ] `connected` nhưng lần dò cuối quá 3 phút → hiện cảnh báo "Chưa xác nhận kết nối" (socket có thể đã chết, spike).
- [ ] Trạng thái đổi → bảng tự cập nhật qua realtime, không cần tải lại (US-INB-07 dùng cùng kênh realtime).
- [ ] Chủ sở hữu thấy mọi cơ sở; ai khác xem được bảng và với phạm vi nào: **Q-24**. Không có quyền → 403; tài khoản kênh ngoài phạm vi không có trong danh sách.
- [ ] Bảng không hiện SĐT, cookie hay Zalo ID của tài khoản.

**Ghi chú:** hiển thị giờ `Asia/Ho_Chi_Minh`, lưu UTC.
**Ưu tiên:** Must · **Ước lượng:** M

## US-CH-07: Cảnh báo trong ứng dụng khi phiên rớt

**Là** Chủ sở hữu, **tôi muốn** được báo ngay khi một tài khoản Zalo rớt phiên, **để** quét QR lại trước khi khách phải chờ lâu.

**Tiêu chí nghiệm thu**
- [ ] Given tài khoản chuyển sang `qr_required`, `taken_over` hoặc `blocked` (hoặc `disconnected` quá 5 phút) Then Chủ sở hữu đang mở ứng dụng thấy thanh cảnh báo có nút tới trang "Kênh Zalo" trong ≤ 5 giây.
- [ ] Nhân viên có `chat.view` ở cơ sở đó thấy dòng trạng thái ngắn "Zalo cơ sở X đang mất kết nối" ở hộp chat (không có nút quản lý, không lý do kỹ thuật).
- [ ] Sự kiện phát qua outbox (`channel_account.status_changed`) cùng transaction với lần ghi trạng thái; chỉ user có quyền nhận (bất biến 2).

**Ghi chú:** Web Push báo Chủ sở hữu khi không mở app là phạm vi S3 (module PUSH); S2 phát sự kiện outbox để S3 gắn vào mà không sửa lõi.
**Ưu tiên:** Should · **Ước lượng:** S

## US-CH-08: Danh sách Zalo của từng cơ sở và Zalo mặc định

**Là** Chủ sở hữu, **tôi muốn** chọn Zalo nào mỗi cơ sở được dùng và Zalo mặc định của cơ sở, **để** nhiều cơ sở dùng chung một Zalo hoặc mỗi cơ sở một Zalo.

**Tiêu chí nghiệm thu**
- [ ] Chỉ người có `channel.connect` phạm vi `all` sửa được danh sách Zalo của cơ sở và Zalo mặc định; Quản lý gọi API sửa → 403 (M9).
- [ ] Một Zalo dùng ở nhiều cơ sở vẫn chỉ có một phiên và một hàng đợi gửi (M2).
- [ ] Tài khoản `active` luôn thuộc ít nhất 1 cơ sở; bỏ cơ sở cuối cùng → 409 `CHANNEL_ACCOUNT_NEEDS_BRANCH` (M9).
- [ ] Zalo mặc định của cơ sở phải là Zalo `active` có trong danh sách của cơ sở đó; sai → 422 (A15; M1).
- [ ] Gỡ một cơ sở khỏi danh sách của Zalo: nhân viên của cơ sở đó mất hội thoại của Zalo ấy từ request kế tiếp, không còn nhận realtime/push (M4, M5).
- [ ] Mỗi lần đổi danh sách hoặc Zalo mặc định ghi audit `channel_account.branches_changed` chỉ gồm id và cờ, cùng transaction với thao tác (M9; bất biến 8).
- [ ] Quét QR cùng một Zalo ở cơ sở khác bị từ chối; giao diện hướng dẫn thêm cơ sở vào danh sách của Zalo đang có (M2).

**Ghi chú:** task S15-02, S15-03, S15-11; ADR 0003. Wireframe `channel-accounts.md` mục "S15: danh sách Zalo theo cơ sở".
**Ưu tiên:** Must · **Ước lượng:** M

## US-CH-09: Quản lý kết nối và quét lại Zalo

**Là** Quản lý, **tôi muốn** kết nối Zalo cho cơ sở mình và quét QR lại khi phiên rớt, **để** không phải chờ Chủ sở hữu.

**Tiêu chí nghiệm thu**
- [ ] Quản lý (role hệ thống) kết nối Zalo mới khi phạm vi `channel.connect` của mình phủ cơ sở tạo (M9).
- [ ] Quản lý quét QR lại khi phạm vi phủ ít nhất 1 cơ sở trong danh sách của Zalo đó (M9).
- [ ] Quản lý gỡ Zalo chỉ khi tài khoản thuộc đúng một cơ sở và cơ sở đó trong phạm vi; Zalo dùng chung nhiều cơ sở → 403 (M9).
- [ ] Custom role vẫn không cấp được `channel.connect`; câu bất biến 3 đổi cùng code ở S15-03 (M9, M21).
- [ ] Kết nối, quét lại, gỡ ghi audit như S2, cùng transaction với thao tác (bất biến 8).
- [ ] Mỗi route kết nối, quét lại, gỡ có test 4 ca quyền (`permissions.md` §8) (M23).

**Ghi chú:** task S15-03; ADR 0003. Lệch brief §5 (Q-27 (3)): brief ghi Quản lý "Không" kết nối/gỡ tài khoản Zalo (M22).
**Ưu tiên:** Must · **Ước lượng:** M

## US-CH-10: Nhắc cho phép tin từ người lạ

**Là** Chủ sở hữu hoặc Quản lý đang kết nối Zalo, **tôi muốn** được nhắc bật nhận tin nhắn từ người lạ, **để** khách mới nhắn không bị lọt.

**Tiêu chí nghiệm thu**
- [ ] Màn kết nối (hộp QR, cả khi quét lại) và thẻ tài khoản hiện lời nhắc "Phải cho phép nhận tin nhắn từ người lạ trong cài đặt Zalo, nếu không khách mới nhắn sẽ không vào hộp chat" (M9).
- [ ] Lời nhắc chỉ là chữ, không gọi Zalo để kiểm cài đặt (bất biến 10).

**Ghi chú:** task S15-11; ADR 0003.
**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S2

- Web Push khi phiên rớt (S3, PUSH).
- Kênh `zalo_oa` / ZNS (Phase 2): chỉ chừa `kind` trong schema và `MessagingChannel`.
- Nhiều hơn 1 tài khoản mỗi cơ sở: schema cho phép, cấu hình mặc định 1.
- Đo hạn mức gửi an toàn (Q-01): PoC với spa thật. Q-07 đã kiểm 07/12/2026, khớp theo `globalId` (S15-14).

## Câu hỏi mở

- Q-01, Q-02, Q-07, Q-08 (đã có); Q-21 (gateway liệt kê tài khoản trên mọi tenant), Q-24 (ai xem bảng sức khỏe kết nối), Q-25 (Super Admin xem sức khỏe phiên) trong `open-questions.md`.
