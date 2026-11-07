# Nghiệm thu S2-20: kênh Zalo với tài khoản thử nghiệm

Mục đích: chủ dự án chạy thử toàn bộ luồng Zalo của S2 trên stack dev, qua giao diện web, ở **chế độ DB** của gateway. Kết quả dùng để nghiệm thu S2-20 và, nếu các bước đối chiếu đạt, đóng luôn S0-10 (bảng đối chiếu ở `apps/zalo-gateway/README.md`, mục "Nghiệm thu của chủ dự án").

> **Chỉ dùng tài khoản Zalo thử nghiệm (Q-02).** Không dùng Zalo thật của spa, không nhắn khách thật.
>
> Không trả lời Q-01 (tốc độ gửi an toàn) hay Q-07 (`uid` của cùng một người giữa hai tài khoản Zalo) bằng bài thử này.

| Thông tin                         | Giá trị       |
| --------------------------------- | ------------- |
| Ngày                              |               |
| Người chạy                        |               |
| Commit `dev`                      |               |
| Phiên bản `zca-js`                | `2.2.0`       |
| Tài khoản thử nghiệm A (dạng che, ví dụ `09xx xxx 123`) |               |

**Cách ghi kết quả:** cột `Kết quả` có ô `[ ]`, điền `Đạt`, `Lỗi` hoặc `Bỏ qua`. Dòng **(quan sát)** không có kết quả định trước: ghi lại điều thấy, `Đạt` nghĩa là đã quan sát và ghi xong. Không dán cookie, token, mã QR, SĐT đầy đủ, nội dung tin hay tên khách. Lỗi: ghi mã lỗi và dòng log có mã từ `make zalo-logs` (log chỉ có mã, không có nội dung tin).

## 0. Chuẩn bị

| #   | Bước                                                                                                                                                                                                                                   | Mong đợi                                                                                                          | Kết quả | Ghi chú |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| 0.1 | Thiết bị: điện thoại A đăng nhập Zalo thử nghiệm "của spa"; tài khoản Zalo B đóng vai khách, đã kết bạn với A. B và C cũng phải là tài khoản Zalo thử nghiệm, không phải khách thật. Tùy chọn: tài khoản C (người lạ, chưa kết bạn với A) và một máy có Zalo PC đăng nhập A                                    | Đủ thiết bị                                                                                                       | [ ]     |         |
| 0.2 | `.env`: `ZALO_ACCOUNTS` và `ZALO_CREDENTIALS_KEY_HOST_FILE` để trống                                                                                                                                                                   | Chế độ DB. Còn `ZALO_ACCOUNTS` thì gateway chạy chế độ file (không đọc tài khoản từ DB, bước A1 sẽ không kết nối); chỉ còn `ZALO_CREDENTIALS_KEY_HOST_FILE` mà `ZALO_ACCOUNTS` trống thì gateway thoát mã `78`, log `gateway.config_invalid`                          | [ ]     |         |
| 0.3 | `.env`: không đặt `CRYPTO_MASTER_KEY`, `CRYPTO_MASTER_KEY_FILE`, `CRYPTO_MASTER_KEY_VERSION`, `CRYPTO_MASTER_KEYRING_FILE`; DB dev đã seed bằng khóa riêng thì tạo lại DB trước (`CRYPTO_MASTER_KEY_MISMATCH` nếu lệch)                                                                                                                                                                         | Gateway trong Compose không nhận các biến này và dùng khóa dev dựng sẵn như api; đặt khóa riêng thì gateway không giải được phiên | [ ]     |         |
| 0.4 | `make up`, `make migrate`, lần đầu `make platform-admin ARGS="create --email … --name …"`, rồi `SEED_ALLOW=dev make seed`                                                                                                                 | Seed in link kích hoạt của chủ demo (chỉ in lần đầu)                                                               | [ ]     |         |
| 0.5 | Mở link kích hoạt, đặt mật khẩu, đăng nhập `http://demo.spa.localhost` (đổi `HTTP_HOST_PORT` thì thêm `:<cổng>`)                                                                                                                       | Vào được bằng Chủ sở hữu                                                                                          | [ ]     |         |
| 0.6 | Nhân viên → "Thêm nhân viên" ở cơ sở 1, role hệ thống: Quản lý Q, Sale S1, Sale S2, KTV K. Mở link của từng người, đặt mật khẩu                                                                                                        | Bốn tài khoản đăng nhập được                                                                                      | [ ]     |         |
| 0.7 | `make zalo-spike` (sau `make up`)                                                                                                                                                                                                      | Gateway healthy                                                                                                   | [ ]     |         |
| 0.8 | `make zalo-logs` ở một terminal riêng, để chạy suốt bài thử                                                                                                                                                                            | Có log `gateway.started`; không có `gateway.config_invalid`, không có `supervisor.reconcile` mã `ACCOUNTS_LIST_FAILED` lặp lại                                                  | [ ]     |         |

## A. Kết nối

| #   | Bước                                                                                                                                       | Mong đợi                                                                                                                         | Kết quả | Ghi chú |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| A1  | Chủ sở hữu: Kênh Zalo → "Kết nối" ở cơ sở 1 → "Hiện mã QR" → quét bằng điện thoại A                                                        | Mã QR hiện ≤ 10 giây; "Đang chờ quét…" → "Đang kết nối…" → "Đã kết nối" không cần tải lại trang; tên Zalo của A hiện             | [ ]     |         |
| A2  | Xem bảng "Sức khỏe kết nối"                                                                                                                | "Đã kết nối"; "Dò sống cuối" cập nhật trong khoảng 1 phút                                                                        | [ ]     |         |
| A3  | Nhật ký thao tác (`/cai-dat/nhat-ky`)                                                                                                      | Có dòng `channel.connected` (ghi lúc bấm "Kết nối")                                                                              | [ ]     |         |
| A4  | Terminal: `docker compose --profile zalo restart zalo-gateway`                                                                             | Về "Đã kết nối", không cần quét QR                                                                                               | [ ]     |         |
| A5  | (Tùy chọn) Ở một lần quét lại khác, để mã QR hết hạn (vài phút không quét)                                                                 | "Mã QR đã hết hạn"; "Tạo mã mới" cho mã mới quét được                                                                            | [ ]     |         |
| A6  | Super Admin: `http://admin.spa.localhost/quan-tri/kenh-zalo`                                                                               | Thấy tài khoản của tenant demo kèm trạng thái; không có tên Zalo, Zalo ID, SĐT                                                   | [ ]     |         |

## B. Nhận tin (B gửi tới A)

Mỗi dòng B1–B7: tin hiện trong hộp chat của Chủ sở hữu trong < 2 giây (đếm tay), đúng một lần; ảnh, video, tệp, ghi âm mở được qua hệ thống (không phải link Zalo).

| #   | Bước                                                            | Mong đợi                                                                                                       | Kết quả | Ghi chú |
| --- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| B1  | Văn bản                                                         | Như trên                                                                                                       | [ ]     |         |
| B2  | Sticker                                                         | Như trên; bong bóng ghi "Sticker" (chưa hiện hình sticker), không có "Không tải được tệp" | [ ]     |         |
| B3  | Ảnh                                                             | Như trên, ảnh mở được                                                                                          | [ ]     |         |
| B4  | Video                                                           | Như trên, video mở được                                                                                        | [ ]     |         |
| B5  | Tệp                                                             | Như trên, tệp tải được                                                                                         | [ ]     |         |
| B6  | Ghi âm                                                          | Như trên, ghi âm nghe được                                                                                     | [ ]     |         |
| B7  | Link                                                            | Như trên; tiêu đề trang (nếu có) và địa chỉ bấm được, mở tab mới; danh sách hội thoại hiện tiêu đề (S2-21c)                                                                                   | [ ]     |         |
| B8  | B thu hồi một tin đã gửi                                        | Tin hiện "Tin nhắn đã bị thu hồi"                                                                              | [ ]     |         |
| B9  | (Tùy chọn) C (người lạ) nhắn tới A                              | Hội thoại vào tab "Chưa phân công"; hồ sơ khách chỉ có Zalo ID                                                 | [ ]     |         |
| B10 | (Tùy chọn) Tin trong một nhóm Zalo có A                         | **(quan sát)** Ghi điều thấy. Theo Q-22: hiện như hội thoại của cơ sở, chỉ vai trò có `chat.view` phạm vi cơ sở/tất cả (Chủ sở hữu, Quản lý, Bác sỹ theo mẫu role) thấy             | [ ]     |         |

## C. Gửi tin

| #   | Bước                                                                                     | Mong đợi                                                                                         | Kết quả | Ghi chú |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------- | ------- |
| C1  | Chủ sở hữu trả lời B từ hộp chat                                                         | "Đang gửi" → "Đã gửi"; B nhận đúng một lần; tin **không** mang nhãn "Gửi từ thiết bị khác"       | [ ]     |         |
| C2  | Gửi 3 tin liên tiếp                                                                      | Tới B cách nhau ≥ 5 giây, đúng thứ tự. Không thử chạm trần giờ/ngày                              | [ ]     |         |
| C3  | Trả lời B bằng app Zalo trên điện thoại A                                                | Tin hiện trong hộp chat với nhãn "Gửi từ thiết bị khác"                                          | [ ]     |         |
| C4  | Trả lời B từ Zalo PC của A                                                               | **(quan sát)** Ghi nhãn hiện ra                                                                  | [ ]     |         |
| C5  | Zalo PC của A mở song song ít nhất 10 phút, trong lúc B nhắn và hộp chat trả lời         | Trạng thái giữ "Đã kết nối", không bị ngắt (xác nhận Q-08)                                       | [ ]     |         |

## D. Mất kết nối và bù tin

> Chạm hạn mức 10 lần khởi động lại/giờ thì tài khoản sang `blocked` (lâu dài, quét lại bị từ chối) và các bước G, H không chạy được. Chỉ ở dev, gỡ dấu này bằng `make zalo-reset` (xóa cả bộ đếm hạn mức gửi). Nên làm D4 sau cùng.

> Không tắt mạng lâu hơn nhiều so với 5 phút: mỗi lần nối lại thất bại tính vào giới hạn 10 lần khởi động lại mỗi giờ; quá giới hạn thì tài khoản thành "Đã dừng, cần quét lại" và không quét lại được. Gặp trạng thái này: ghi `Lỗi`, dừng mục D và báo lại.

| #   | Bước                                                                                                                                         | Mong đợi                                                                                                                                                                                                                                                                                | Kết quả | Ghi chú |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| D1  | **Bắt buộc:** cắt mạng máy chạy stack 5 phút (tắt Wi-Fi / chế độ máy bay); B gửi 3–4 tin trong lúc đó; bật lại mạng                          | Bảng sức khỏe qua "Mất kết nối, đang thử lại" (hoặc "Chưa xác nhận kết nối") rồi về "Đã kết nối"; "Rớt 24h" tăng; mọi tin gửi lúc mất mạng có trong hộp chat, mỗi tin đúng một lần. Thanh cảnh báo của Chủ sở hữu chỉ hiện khi mất kết nối quá 5 phút: nếu hiện thì tự ẩn khi về "Đã kết nối" | [ ]     |         |
| D2  | Terminal: `docker compose --profile zalo stop zalo-gateway`; B gửi 2 tin; `make zalo-spike`                                                  | Hai tin về hộp chat, không cần quét QR                                                                                                                                                                                                                                                  | [ ]     |         |
| D3  | Terminal: `docker compose restart worker` trong lúc B đang gửi                                                                               | Không mất tin, không trùng tin                                                                                                                                                                                                                                                          | [ ]     |         |
| D4  | Khi đang "Đã kết nối": `docker compose restart redis`; B gửi 2–3 tin ngay trong lúc Redis khởi động lại; chờ ≥ 2 phút                         | **(quan sát, nghi vấn S2-19e)** Ghi tin nào về, tin nào thiếu, sau bao lâu thì về                                                                                                                                                                                                       | [ ]     |         |

## E. Phân quyền và realtime

Dùng hai trình duyệt hoặc hai profile để mở cùng lúc. Theo role hệ thống (`packages/shared/src/system-role-templates.ts`): Sale có `chat.view` ở `assigned` và `chat.queue` ở `branch`; KTV chỉ có `chat.view` ở `assigned`; Quản lý có `chat.view`, `channel.view` ở `branch`, không có `channel.connect`. Ở S2 chưa có tự gán người phụ trách khi Sale trả lời đầu tiên, cũng chưa có giao diện phân công (`permissions.md` §7.1 mục 2b: làm ở S3).

| #   | Bước                                                                                              | Mong đợi                                                                                                                                                                                                                   | Kết quả | Ghi chú |
| --- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| E1  | B nhắn (hội thoại chưa có người phụ trách); xem hộp chat bằng S1, S2, Q, K                         | S1 và S2 thấy hội thoại ở tab "Chưa phân công"; Q thấy; K không thấy. S1 mở hội thoại từ tab đó: ô soạn hiện "Bạn chỉ có quyền xem hội thoại này" và "Khách đang chờ phân công. Quản lý cơ sở sẽ phân công khách này."   | [ ]     |         |
| E2  | Chép URL hội thoại của B từ trình duyệt Chủ sở hữu, mở bằng K                                     | Trang "Không tìm thấy hội thoại"                                                                                                                                                                                           | [ ]     |         |
| E3  | Mở hộp chat ở trình duyệt Chủ sở hữu, S1 và K; B nhắn tiếp                                        | Tin hiện realtime ở trình duyệt Chủ sở hữu và S1, **không** hiện ở trình duyệt K                                                                                                                                          | [ ]     |         |
| E4  | Đăng nhập Q, mở Kênh Zalo                                                                         | Thấy hội thoại của cơ sở 1 trong hộp chat; thấy bảng sức khỏe; **không** có nút Kết nối, Quét QR lại, Gỡ                                                                                                                  | [ ]     |         |
| E5  | S1 hoặc K mở `/cai-dat/kenh-zalo`                                                                 | Trang 403; menu không có "Kênh Zalo"                                                                                                                                                                                       | [ ]     |         |
| E6  | Q (Q-24) và Chủ sở hữu bấm "Chi tiết" ở Kênh Zalo; S1 mở `/cai-dat/kenh-zalo/huong-dan`           | Q và Chủ sở hữu thấy hướng dẫn; S1 bị 403                                                                                                                                                                                  | [ ]     |         |

## F. Push

| #   | Bước                                          | Mong đợi                                                                                            | Kết quả | Ghi chú |
| --- | --------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------- | ------- |
| F1  | Web Push theo quyền là S3, không kiểm ở S2    | Điền `Bỏ qua`. Ở S2 kiểm thay bằng thanh cảnh báo trong app (D1, G1) và realtime (E3)               | [ ]     |         |

## G. Phiên bị chiếm (Zalo Web)

Làm sau A–F.

| #   | Bước                                                                           | Mong đợi                                                                                                                                                                         | Kết quả | Ghi chú |
| --- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| G1  | Mở Zalo Web bằng tài khoản A                                                    | Trạng thái "Bị ngắt (Zalo Web mở ở nơi khác)", lý do "Zalo Web mở ở nơi khác", thanh cảnh báo hiện; log `session.state` `taken_over` với `closeCode` `3000`/`3003`, không có `supervisor.child_restart_scheduled` | [ ]     |         |
| G2  | Terminal: `docker compose --profile zalo restart zalo-gateway`                 | Vẫn "Bị ngắt", không tự đăng nhập                                                                                                                                                | [ ]     |         |
| G3  | B nhắn 1–2 tin trong lúc đang bị ngắt                                          | Ghi giờ gửi                                                                                                                                                                      | [ ]     |         |
| G4  | Đóng Zalo Web; Chủ sở hữu bấm "Quét QR lại" → quét bằng A                      | Về "Đã kết nối" (chế độ DB: không cần `make zalo-reset`)                                                                                                                         | [ ]     |         |
| G5  | Xem hội thoại của B                                                            | **(quan sát)** Ghi tin của G3 có được lấy bù không                                                                                                                               | [ ]     |         |

## H. Quét lại và gỡ

| #   | Bước                                                                     | Mong đợi                                                                                                                                                | Kết quả | Ghi chú |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| H1  | Đang "Đã kết nối", bấm "Quét QR lại"                                     | Hộp xác nhận nói phiên hiện tại sẽ bị ngắt → "Ngắt và quét lại" → quét A → "Đã kết nối"; nhật ký có `channel.rescanned`                                  | [ ]     |         |
| H2  | (Tùy chọn) Quét lại bằng C (khác A), sau đó quét lại bằng A              | Quét bằng C bị từ chối, hướng dẫn gỡ tài khoản cũ rồi kết nối mới; quét bằng A về "Đã kết nối"                                                          | [ ]     |         |
| H3  | "Gỡ": gõ đúng tên cơ sở để xác nhận                                      | Phải gõ đúng tên mới gỡ được; hội thoại cũ vẫn xem được, ô soạn không gửi được; nhật ký có `channel.removed`; B nhắn thì không có tin mới                 | [ ]     |         |
| H4  | Kết nối lại cơ sở 1 bằng A                                               | **(quan sát)** Ghi hội thoại cũ và mới hiện thế nào. Không coi là lỗi; liên quan Q-07, không kết luận                                                   | [ ]     |         |

## I. Hướng dẫn trong app

| #   | Bước                                                                      | Mong đợi                                                               | Kết quả | Ghi chú |
| --- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------- | ------- |
| I1  | Kênh Zalo → "Chi tiết"; mở thêm trên điện thoại (hoặc cửa sổ ≤ 400 px)    | Hướng dẫn mở ra; đọc được ở ≤ 400 px, không cuộn ngang                 | [ ]     |         |
| I2  | Đọc hướng dẫn, so với điều thấy ở A–H                                     | Nội dung khớp; ghi chỗ lệch                                            | [ ]     |         |

## Kết quả

| Ngày | Người chạy | Commit dev | Mục đạt | Mục lỗi (số issue) | Ghi chú |
| ---- | ---------- | ---------- | ------- | ------------------ | ------- |
|      |            |            |         |                    |         |

Bước bắt buộc: A1–A4, B1–B8, C1–C3, C5, D1–D3, E1–E5, G1, G2, G4, H1, H3, I1.

Tiếp theo: gửi lại bảng đã điền trong phiên cook; cook ghi kết quả ở S2-20c, mỗi lỗi một issue, không sửa trong S2-20.
