# zalo-gateway

Service riêng chạy zca-js (ADR 0001): supervisor fork một tiến trình con cho mỗi tài khoản Zalo, ghi sự kiện vào Redis Stream của tài khoản `zalo:events:<channelAccountId>`. Ở S0 chỉ chạy trên máy dev, qua profile Compose `zalo`; `make up`, `make test` và CI không bao giờ khởi động nó. Kết quả PoC và các lỗi đã vá: [báo cáo spike](../../docs/research/zca-spike/REPORT.md).

> **Chỉ dùng tài khoản Zalo thử nghiệm** (bất biến 10; `open-questions.md` Q-02). Không dùng tài khoản thật của spa, không nhắn khách thật.
>
> **Khi gateway đang chạy, không mở Zalo Web hay Zalo PC bằng tài khoản đó.** Zalo chỉ cho một phiên web: mở thêm sẽ đá phiên của gateway ra (mã `3000`/`3003`) và tài khoản dừng hẳn, không tự đăng nhập lại. Zalo PC chưa kiểm chứng, coi như cũng có thể đá phiên (spike mục 9). App Zalo trên điện thoại vẫn dùng bình thường.

## Vận hành (dev, tài khoản thử nghiệm)

Mọi lệnh chạy ở thư mục gốc repo, trong Docker. `docker compose …` tự đọc `COMPOSE_PROJECT_NAME` trong `.env` (worktree: thêm `ZALO_HOST_PORT` riêng).

### 1. Khóa phiên và tài khoản (chỉ chế độ file dev)

Các bước dưới đây chỉ dành cho chế độ file dev; chế độ DB xem mục S2-07 bên dưới.

1. Tạo khóa phiên theo README gốc (**bắt buộc** cho nghiệm thu; chỉ bỏ qua khi chạy thử nhanh trên máy), mục "Khóa phiên Zalo dev": file ngoài repo, base64 của đúng 32 byte, mode `0600`; Linux: chủ file là uid `1000` (user `node` trong container), ví dụ `sudo chown 1000 <file>`. Không đặt khóa thì gateway vẫn chạy nhưng không lưu phiên: lần nào khởi động cũng phải quét QR.
2. Trong `.env`:

   ```bash
   ZALO_CREDENTIALS_KEY_HOST_FILE=/Users/<bạn>/.config/spamkt/zalo-dev/credentials.zalo.key
   ZALO_ACCOUNTS=[{"tenantId":"0199f000-0000-7000-8000-00000000d001","channelAccountId":"<uuid cố định>"}]
   ```

   `channelAccountId` là UUID tự sinh (`uuidgen | tr A-Z a-z`), giữ nguyên giữa các lần chạy: phiên, bộ đếm hạn mức và consumer group gắn theo id này. `ZALO_ACCOUNTS` chỉ chứa phạm vi, không bao giờ chứa cookie hay mật khẩu. Sai cấu hình: gateway thoát mã `78`, log `gateway.config_invalid` chỉ có tên biến.

### 2. Lệnh

| Lệnh                                                 | Việc                                                                                                                                                                                                                          |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make zalo-spike`                                    | Build và chạy `zalo-gateway`, chờ healthy, in địa chỉ trang dev. Docker không tự khởi động lại container (`restart: 'no'`): gateway thoát hay máy khởi động lại thì chạy lại lệnh này.                                        |
| `make zalo-logs`                                     | Theo dõi log JSON (chỉ có mã, không có cookie, token hay nội dung tin).                                                                                                                                                       |
| `make zalo-token`                                    | In mã truy cập trang dev (`/data/dev-http-token`, mode `0600`). Mã đổi sau **mỗi** lần gateway khởi động.                                                                                                                     |
| `docker compose --profile zalo restart zalo-gateway` | Khởi động lại, dùng phiên đã lưu.                                                                                                                                                                                             |
| `docker compose --profile zalo stop zalo-gateway`    | Dừng êm: con xả hàng gửi và ghi bền trước (tối đa 4 phút).                                                                                                                                                                    |
| `make zalo-reset`                                    | Dừng gateway và **xóa** volume `zalodata`: phiên file dev đã mã hóa (không xóa phiên DB), bộ đếm hạn mức gửi, dấu "dừng hẳn", mã truy cập và sổ gửi thử của trang dev. Không đụng Postgres, Redis (`zalo:events` còn nguyên). |

> **Không dùng `make zalo-reset` để gửi được thêm tin.** Lệnh này xóa cả bộ đếm 20 tin/giờ, 150 tin/ngày. Sau khi reset, tự đếm số tin đã gửi trong giờ/ngày đó và không vượt hạn mức (Q-01 còn mở).

### 3. Trang dev (QR và gửi thử)

- Chỉ khi `NODE_ENV=development` và `ZALO_DEV_HTTP=true` (mặc định của profile). Trong container nghe `0.0.0.0:58080`; máy host chỉ publish `127.0.0.1:${ZALO_HOST_PORT}` (mặc định `http://127.0.0.1:58080`), không qua Caddy, không mở ra mạng LAN.
- Chỉ nhận đúng các Host/Origin trong `ZALO_DEV_HTTP_ORIGIN` (mặc định `http://127.0.0.1:<ZALO_HOST_PORT>`, `http://localhost:<ZALO_HOST_PORT>`); mở bằng địa chỉ khác bị từ chối (`HOST_REJECTED`/`ORIGIN_REJECTED`).
- Dán kết quả `make zalo-token` vào ô "Mã truy cập", chọn tài khoản: trang hiện trạng thái và mã QR khi cần đăng nhập (quét bằng app Zalo trên điện thoại của tài khoản thử nghiệm).
- "Gửi thử" đi qua supervisor vào hàng đợi gửi của tài khoản (không đường tắt), nên chịu hạn mức: cách nhau ≥ 5 giây (+ ngẫu nhiên tới 5 giây), 20 tin/giờ, 150 tin/ngày. Đã chạm trần giờ/ngày thì "Gửi thử" bị từ chối ngay với `rate_limited` (không nằm chờ trong hàng).
- Kết quả "Không rõ kết quả" (`unknown`): gateway **không bao giờ tự gửi lại**. Bấm "Gửi thử" lần nữa là tạo một tin **mới** (id mới), khách có thể nhận hai lần: luôn kiểm tra trên điện thoại trước, chỉ gửi lại khi chắc tin chưa tới.
- Nút "Thử lại" chỉ hiện khi lỗi chắc chắn chưa gửi (lỗi `retryable`), khi mất phản hồi hoặc khi gặp 503; nút này dùng lại **đúng id cũ**, server giữ kết quả theo id nên không bao giờ gửi trùng.

### 4. Sự cố và khôi phục

- **Đóng bất thường, dò sống không phản hồi** (`1006`, 20 giây không có `old_messages`): con thoát, supervisor khởi động lại riêng tài khoản đó (10 giây, nhân đôi tới 5 phút) bằng phiên đã lưu rồi lấy bù tin. Quá 10 lần trong một giờ: tài khoản bị chặn (`RESTART_BUDGET_EXHAUSTED`), không tự chạy lại.
- **Phiên bị chiếm** (`session.state` = `taken_over`, `closeCode` `3000`/`3003`): tài khoản dừng hẳn và dấu này được lưu, khởi động lại container cũng không tự đăng nhập. Gateway không tự giành lại; chủ dự án quyết định kết nối lại: đóng Zalo Web/PC, `make zalo-reset`, `make zalo-spike`, quét QR mới. Reset xóa cả bộ đếm hạn mức (xem cảnh báo trên).
- **Gateway chết giữa chừng**: raw đã ghi bền trước khi xử lý. Mỗi tài khoản có consumer group `gateway:<channelAccountId>` trên `zalo:events:<channelAccountId>`; khi khởi động, trước khi mở phiên Zalo, con xử lý lại entry đã đọc mà chưa xong rồi entry chưa ai đọc. Nếu group không còn khi con khởi động, tạo lại ở `0`; NOGROUP trong lúc chạy dùng `readThrough` (hoặc mốc ngay trước entry chưa xong cũ nhất), không luôn quay về `0`. Entry lỗi quá 5 lần bị "đỗ": rejection `replay_exhausted` ghi vào `zalo:events:dead`, raw được giữ trong `zalo:events:<channelAccountId>` khi `raw_id` còn được ghim trong chỉ mục theo tài khoản, kể cả quá ngưỡng tuổi cắt thường, nhưng chỉ tới trần `ZALO_DEAD_PIN_MAX_HOURS` (xem [Chạy lại dead letter](#chạy-lại-dead-letter-s2-06c)). Kiểm tra:

  ```bash
  docker compose exec redis valkey-cli XINFO GROUPS zalo:events:<channelAccountId> # pending của gateway:<id>
  docker compose exec redis valkey-cli SMEMBERS zalo:events:streams       # chỉ mục tài khoản
  docker compose exec redis valkey-cli XLEN zalo:events:dead             # > 0: có entry bị đỗ/từ chối
  docker compose exec redis valkey-cli XREVRANGE zalo:events:<channelAccountId> + - COUNT 10   # sự kiện mới nhất
  ```

  Entry `kind=event` có `event_type` (`message`, `recall`, `status`, …) và `payload` JSON (`origin`, `msgType`, `ts`, …). Stream chứa nội dung tin của tài khoản thử nghiệm: chỉ xem trên máy dev, không dán ra ngoài. Chính sách cắt ở mục S2-06b bên dưới.

- **Hoàn tác**: `docker compose --profile zalo stop zalo-gateway`, `make zalo-reset`, xóa `ZALO_ACCOUNTS` khỏi `.env`. Xóa luôn sự kiện trong Redis: `make clean` (xóa **mọi** volume, cả DB dev).

## Nghiệm thu của chủ dự án (tài khoản thử nghiệm)

Chưa làm; điều kiện để đóng S0-10 (`docs/plan/tasks/S0.md`). Cần: khóa phiên đã cấu hình (bước 1.1), tài khoản Zalo thử nghiệm của spa (Q-02) đăng nhập trên một điện thoại, và một tài khoản Zalo khác đóng vai khách. Chạy theo thứ tự; mục 9 làm cuối vì cần reset. Không trả lời Q-01 (tốc độ gửi an toàn) hay Q-07 (`uid` giữa hai tài khoản) bằng bài thử này.

Theo dõi: `make zalo-logs | grep -E 'session.state|credentials_saved|child_exited|restart_scheduled'` và lệnh `XREVRANGE` ở trên.

| #   | Bước                                                                                                                                                                                                                                                                                                                                        | Quan sát mong đợi                                                                                                                                                                                                                                             | Kết quả |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 1   | `make zalo-spike`, mở trang dev, nhập `make zalo-token`, quét QR                                                                                                                                                                                                                                                                            | `session.state` `qr_required` → `connected`; `session.credentials_saved`                                                                                                                                                                                      | [ ]     |
| 2   | `docker compose --profile zalo restart zalo-gateway`                                                                                                                                                                                                                                                                                        | Về `connected`, không có `qr_required`, không cần quét                                                                                                                                                                                                        | [ ]     |
| 3   | Từ tài khoản "khách" gửi: văn bản, sticker, ảnh, video, tệp, ghi âm                                                                                                                                                                                                                                                                         | Mỗi tin một entry `event_type message`, `origin customer`, `msgType` theo báo cáo spike mục 2 (`webchat`, `chat.sticker`, `chat.photo`, `chat.video.msg`, `share.file`, `chat.voice`)                                                                         | [ ]     |
| 4   | Trang dev: "Gửi thử" tới `uid` của khách (lấy `threadId` ở bước 3)                                                                                                                                                                                                                                                                          | Trang báo "Đã gửi."; khách nhận tin; entry `origin staff` mang `externalMessageId` = khóa của lần bấm (ghép echo). Nếu thấy `other_device` thay vì `staff`: ghi lại (echo bị xả sớm, #120; lõi ghép bền ở S2)                                                 | [ ]     |
| 5   | Trả lời khách bằng app điện thoại của tài khoản thử nghiệm                                                                                                                                                                                                                                                                                  | Entry `origin other_device`, không bị nhầm thành `staff`                                                                                                                                                                                                      | [ ]     |
| 6   | Khách thu hồi một tin đã gửi                                                                                                                                                                                                                                                                                                                | Entry `event_type recall` có `recalledMsgId` = `externalEventId` của tin gốc                                                                                                                                                                                  | [ ]     |
| 7   | **Bắt buộc:** cắt mạng máy dev 5 phút (tắt Wi-Fi / chế độ máy bay); trong lúc đó khách gửi vài tin; bật lại. Không tắt lâu hơn nhiều: mỗi lần nối lại thất bại có thể tính vào giới hạn 10 lần/giờ. _Thêm (tùy chọn):_ `docker compose --profile zalo stop zalo-gateway`, khách gửi tin, `make zalo-spike` (dừng có kế hoạch rồi khôi phục) | Đóng bất thường hoặc dò sống thất bại → `child_exited`, `restart_scheduled` (backoff) → `connected` → lấy bù; **mọi** tin gửi trong lúc mất mạng đều có trong stream, không thiếu tin nào (trùng thì được, lõi khử trùng); `XLEN zalo:events:dead` không tăng | [ ]     |
| 8   | Gửi thử 3 tin liên tiếp từ trang dev                                                                                                                                                                                                                                                                                                        | Các tin tới khách cách nhau ≥ 5 giây; không cố gửi tới 20 tin để thử trần (trần giờ/ngày đã có test tự động)                                                                                                                                                  | [ ]     |
| 9   | Mở Zalo Web bằng tài khoản thử nghiệm                                                                                                                                                                                                                                                                                                       | `session.state` `taken_over`, `closeCode` `3000`/`3003`; không có `restart_scheduled`; `restart` container vẫn không tự đăng nhập. Khôi phục theo mục "Phiên bị chiếm"                                                                                        | [ ]     |

Ghi kết quả (ngày, phiên bản `zca-js`, tài khoản thử nghiệm dạng che, mục lỗi + dòng log có mã, không dán cookie, token hay SĐT đầy đủ) vào PR nghiệm thu hoặc bảng dưới:

| Ngày | Người chạy | Mục đạt | Mục lỗi / ghi chú |
| ---- | ---------- | ------- | ----------------- |
|      |            |         |                   |

## Ingress: listener → `zalo:events` (`src/channel/ingest.ts`)

- Mỗi lời gọi (tin, thu hồi, lịch sử, sự kiện phụ, thông báo gửi, `sweep`, `drain`) là một lệnh trong một hàng FIFO có giới hạn (`maxCommands`, tính cả rào đang chờ). Đầy → `ingest_overloaded`; không tiến triển (một bước xong, một admission được cấp, một lần ghi bền) trong `stallTimeoutMs` → `ingest_stalled`. Mặc định = `writer.maxStallMs` (94 s với writer mặc định) + 10 s, và phải lớn hơn `writer.maxStallMs`, nên lỗi của writer luôn được báo trước. Cả hai là lỗi dính: `onFatal`, tiến trình con thoát, lấy bù lại.
- Raw ghi bền trước khi chuẩn hóa hay ghép echo. Mọi lần ghi qua `writer.admit` (chờ chỗ theo FIFO, không thăm dò, không bộ đệm riêng).
- Adapter chỉ gọi SDK gửi sau khi promise `sendStarted` resolve (khi đó `begin` đã chạy sau mọi tin tới trước); reject = không gửi.
- `onComplete` là ack từng entry (XACK, g7), không phải con trỏ: entry xong không theo thứ tự.
- `history` (cả rỗng, cả không phải mảng) và `drain` là rào: chờ mọi entry trước nó ghi bền và xả echo đang giữ. Echo xả ra mang `other_device` tạm; lõi nâng lại khi ghép bền (quyết định 1(a)). Hệ quả: lần dò sống 60 s có thể xả sớm echo của một lệnh gửi đang bay; g8 xem lại (#120).

**Bộ nhớ:** lệnh trong hàng (≤ `maxCommands`) + output đang ghi (≤ `outputWindow`) + context trong correlator (≤ `maxEntries`) + các khoảng hoàn tất gọn + job/waiter của writer. Đầu vào được chép (`structuredClone`) khi nhận, nên một lô `old_messages` chiếm thêm O(kích thước lô) tới khi xử lý xong. g8/g9 phải giới hạn kích thước trang lịch sử (hoặc spool bền) nếu cần trần heap tuyệt đối.

**Ghi lặp lịch sử:** Ingress bỏ item lịch sử có `data.msgId` hợp lệ đã ghi raw bền và chuẩn hóa/đưa vào correlator thành công (từ tin trực tiếp hoặc lịch sử). Bộ nhớ giữ tối đa 5000 id đã chấp nhận trong `Set` theo thứ tự dùng gần nhất; id bị loại có thể ghi lại. Thêm một `Set` riêng tối đa 5000 fingerprint SHA-256 của cặp msgId và payload JSON bị chuẩn hóa từ chối, chỉ thêm khi cả raw và dead letter đã ghi bền. Chỉ bỏ đúng payload bị từ chối giống hệt (thứ tự trường JSON cũng giữ nguyên), không chặn bản hợp lệ khác payload có cùng msgId. Hit làm mới LRU; không giữ nội dung trong cache, không log hash/payload. Payload không có id hợp lệ hoặc không serialize được không khử lặp. Bản đầu chỉ bị cắt khi mọi group đã ack và không còn pin. Khởi động lại quên tập id nên có thể trùng tối đa một lô còn trong cửa sổ nhớ; lõi khử trùng theo `(channel_account_id, zalo_msg_id)`. Dò sống và rào cuối lô giữ nguyên, kể cả lô toàn trùng; 3 item gửi hai lần tạo 6 entry (3 raw + 3 event), lô rỗng không ghi gì.

**Độ trễ:** FIFO nghiêm ngặt: mỗi item tốn một vòng XADD raw nối tiếp, output đi song song trong cửa sổ. Một tin trực tiếp tốn 2 vòng Redis, cộng 2N vòng nếu đứng sau lô lấy bù N item (test đếm vòng). Đo một lần (Docker trên macOS, XADD giả 2 ms, tin trực tiếp mỗi 4 ms): p95 21–38 ms khi có echo đang giữ; p95 ≈ 620–635 ms sau lô 100 item. Khi Redis lỗi, chờ tới hạn của writer (`admissionTimeoutMs`, mặc định 52 s) rồi lỗi dính. Mục tiêu < 2 s p95 chỉ đúng khi lô lấy bù nhỏ và Redis khỏe; p95 thật đo ở dashboard khi có adapter + worker.

## Stream theo tài khoản (S2-06)

| Key                                      | Nội dung                                                        |
| ---------------------------------------- | --------------------------------------------------------------- |
| `zalo:events:<id>`                       | Raw + event + status của một tài khoản                          |
| `zalo:events:dead`                       | Dead letter dùng chung, mỗi entry có header scope đáng tin      |
| `zalo:events:streams`                    | Set chỉ mục UUID tài khoản chữ thường, ghi trước entry đầu tiên |
| `zalo:events:<id>:attempts:gateway:<id>` | Hash marker số lần thử khôi phục                                |

Đã so sánh bốn phương án: A giữ stream chung khiến mỗi group gateway vẫn đọc O(số tài khoản × lưu lượng), một group chậm giữ dữ liệu mọi tài khoản; B tách raw theo tài khoản nhưng giữ event chung làm mất thứ tự raw → event trong một key, phải nối chéo stream, sự kiện phụ chỉ có raw vẫn cần đọc nhiều stream; C tách theo tenant vẫn lặp lưu lượng giữa các tài khoản cùng chuỗi. Chọn D, một stream mỗi tài khoản: group chỉ đọc lưu lượng của mình, giữ thứ tự raw → event, phục hồi và cắt độc lập theo đúng đơn vị tiến trình con. Đổi lại lõi phải khám phá nhiều stream qua một set chỉ mục.

Hợp đồng cho lõi S2-08: đọc `zalo:events:streams`, bỏ thành viên không phải UUID; chỉ dựng key bằng `zaloEventsStreamKey` dùng chung sau khi kiểm UUID. Gateway tạo group `core` ở `0` (MKSTREAM, bỏ qua BUSYGROUP) cùng lần đăng ký chỉ mục bằng Lua nguyên tử, trước entry đầu tiên của con. S2-08 chỉ `XREADGROUP` trên group có sẵn qua các key tài khoản, không tự tạo ở `$`. Group gateway bị mất trước lúc con khởi động được tạo lại ở `0`, đọc phần còn giữ; lõi khử trùng replay. NOGROUP trong lúc chạy tạo lại ở `readThrough`, hoặc lùi về ngay trước entry chưa hoàn tất cũ nhất nếu có.

### Lõi đọc stream (S2-08)

Vai trò `worker` đọc group `core` có sẵn bằng consumer `core:<host>`, chỉ XACK sau COMMIT.
Lõi không bao giờ tạo hoặc thay đổi group/consumer bằng lệnh quản trị. `CORE_INGEST_CONCURRENCY`
(tùy chọn, 1–16, mặc định 4) giới hạn số stream xử lý song song; mỗi stream vẫn tuần tự.
Hash `zalo:events:<id>:attempts:core` đếm lần thử; `CORE_INGEST_MAX_ATTEMPTS` tùy chọn,
1–20, mặc định 5. Dead letter riêng `zalo:core:dead` chứa `v`, `kind=core`, `source_stream`,
`source_id`, `error_code`, `attempts`, `channel_account_id`, `claimed_tenant_id` (nếu là UUID),
`dead_at`, không chứa payload. Entry nguồn được ghim tối đa `ZALO_DEAD_PIN_MAX_HOURS`
(mặc định 168 giờ, tính từ stream id); cần xử lý trong cửa sổ này.
Mã: `invalid_record`, `scope_mismatch`, `invalid_event`, `unsupported_event`, `account_not_found`,
`invalid_data`, `attempts_exhausted`; thiếu group báo `CORE_GROUP_MISSING`, lỗi tạm để thử lại.
Hai raw entry cùng `append_id` tạo hai dòng `channel_events_raw` theo stream id;
tin nhắn vẫn khử trùng theo tài khoản và id nhà cung cấp.

Nâng cấp từ S0 bắt buộc dừng gateway sạch trước khi chuyển phiên bản để con xả hết. Dữ liệu S0 chỉ dành cho dev/test; entry còn sót trong `zalo:events` cũ sẽ không được xử lý, theo chấp nhận của chủ dự án cho dữ liệu dev. Không có công cụ di chuyển. Khi raw consumer khởi động, kiểm `XLEN` key cũ: nếu còn entry, ghi warn một lần mỗi raw client với mã `LEGACY_STREAM_NOT_EMPTY` và số entry; key không tồn tại thì không warn. Không đọc nội dung hay xóa key cũ.

Gateway đã tạo group `core`, nhưng tới khi S2-08 đọc và xác nhận, group giữ mốc ở `0` nên stream chưa được cắt. Mất group gateway khi con dừng sẽ phát lại toàn bộ lịch sử còn giữ khi khởi động, an toàn nhờ xử lý idempotent ở lõi; mất group trong lúc chạy dùng mốc tiến độ như trên.

## Khôi phục raw: consumer group của gateway (`src/channel/raw-consumer.ts`, S0-10g7)

- Mỗi tài khoản một group `gateway:<channelAccountId>` trên stream riêng `zalo:events:<channelAccountId>` (tạo ở `0`), consumer `gateway`. Gateway chỉ XACK group của mình, không bao giờ đụng group của lõi.
- `recover()` chạy trước khi mở phiên Zalo: entry tiến trình trước đã đọc mà chưa xong (XPENDING + XCLAIM), rồi entry chưa ai đọc (`>`), từng lô `batch`. Raw của đúng tenant + tài khoản đi qua `Ingress.replay` (không ghi raw mới), rồi `drain`; entry của tài khoản khác hoặc không phải raw (event đã chuẩn hóa) chỉ XACK, không diễn giải. Lỗi bất ngờ ở tail (vd. writer từ chối ghi rejection) gọi `onFatal` một lần. Khôi phục không phụ thuộc lịch sử Zalo.
- Mỗi lần khôi phục replay một entry tính một lần thử (marker bền, đếm ngay trước replay; lỗi xảy ra trước đó không tính). Quá `maxAttempts` (mặc định 5) thì entry bị đỗ, không mất: rejection `replay_exhausted` mang raw ref trong `zalo:events:dead`, XACK chỉ trong group gateway; raw vẫn nằm trong `zalo:events:<channelAccountId>` chừng nào `raw_id` còn được ghim trong chỉ mục theo tài khoản và chưa quá trần `ZALO_DEAD_PIN_MAX_HOURS`; XACK không tự gỡ pin, nhưng pin quá trần sẽ được dọn để raw có thể bị cắt (xem [Chạy lại dead letter](#chạy-lại-dead-letter-s2-06c)). Entry bị từ chối được XACK khi rejection đã ghi bền, nên khởi động lại không ghi rejection mới. Raw của tài khoản mình bị hỏng (thiếu `append_id`, sai `v` hoặc `channel_kind`) không bị XACK lặng lẽ: ghi rejection `schema_mismatch` (nối bằng `raw_id`), báo `onError`, rồi mới XACK.
- Sau đó `start()` đọc đuôi group (thăm dò `pollMs`, không BLOCK trên kết nối của writer) để raw sống nằm trong PEL; `complete` (là `onComplete` của Ingress) XACK khi entry xong, kể cả khi completion tới trước lần đọc. Không bỏ entry chưa xong hay completion nào: đủ `maxTracked` entry chưa xong thì ngừng đọc, trừ khi completion chờ đọc cũng đầy. `stop()` chờ entry khôi phục đang chạy và tail, đọc tới cuối, chờ XACK; `recover()` bị stop thì reject `invalid_state`. Mất group (NOGROUP) thì tạo lại ngay trước entry chưa xong cũ nhất đã đọc (mốc ban đầu lấy từ last-delivered-id của group), entry đã xong bị đọc lại thì XACK; lỗi đọc kéo dài `readFailureMs` (60 s) thì `onFatal`.
- Entry scope khác trong stream riêng được XACK nguyên trạng, không diễn giải, và báo `foreign_entry` một lần mỗi lô; entry không phải raw của chính tài khoản vẫn XACK lặng lẽ. Entry pending đã bị cắt được XACK và xóa marker lần thử khi khôi phục.

## Cắt stream (S2-06b)

Chỉ cắt entry đã được mọi consumer group xác nhận, không bao giờ cắt entry còn trong PEL hoặc chưa đọc, và chỉ khi cũ hơn `ZALO_STREAM_TRIM_AGE_HOURS`. Cần cả `gateway:<id>` và `core`; group phụ cũng được bảo vệ. **Gateway sở hữu việc tạo group `core` ở `0`**, trước khi công bố stream trong chỉ mục bằng cùng một Lua command. S2-08 chỉ đọc group có sẵn, không tự tạo lại ở `$`.

Gateway tạo consumer đánh dấu `gateway:core-created-at-zero` và consumer chứng thực phụ `gateway:core-created-at-zero:witness` trong chính group. **KHÔNG chạy `XGROUP DELCONSUMER` cho các consumer này**, cũng không tự đổi mốc core bằng `SETID`. Nếu marker chính bị xóa, trim tắt (`UNCERTIFIED_CORE`) cho tới khi gateway đăng ký lại: đăng ký dùng witness còn sống để gọi `XGROUP CREATECONSUMER` idempotent, khôi phục marker. Đăng ký lại không reset group hay PEL. Nếu cả hai chứng thực bị xóa (hoặc group cũ chưa có witness và marker đã mất), gateway không tự chứng nhận lại; cần xử lý vận hành. Group `$` tạo sẵn không có chứng thực và không được trim dù sau đó đã đọc/ack và lag về 0.

Group có `entries-read`/`lag` không xác định thì không trim. Mốc an toàn là pending nhỏ nhất hoặc `last-delivered-id` khi không pending, giữ luôn entry tại mốc. Mốc này đã bảo vệ entry chưa giao khi lag > 0; nhánh `XRANGE` dư thừa đã được bỏ.

Raw cần replay được ghim trong ZSET `zalo:pinned:<channel_account_id>`, tên dựng bởi `zaloPinnedKey` kiểm UUID. Mọi đường ghi dead letter có `raw_id` qua Redis writer thực hiện `ZADD` (member raw_id, score millisecond) và `XADD` trong cùng Lua command, trước XACK. Pin trước append: nếu append lỗi có thể còn pin thừa, nhưng không có dead letter mới chưa được pin. Retry mất phản hồi có thể tạo dead letter trùng, pin vẫn idempotent.

Mỗi nhịp, Lua lấy giờ Redis và dọn bằng `ZREMRANGEBYSCORE` mọi pin có raw millisecond **nhỏ hơn** `now − ZALO_DEAD_PIN_MAX_HOURS`. Biến này hợp lệ trong mọi môi trường, số nguyên 1–2160, mặc định **168 giờ (7 ngày)**; mốc tính từ thời gian raw id, không phải lúc ghi dead letter hay lúc retry. Giá trị 2160 giờ không bị giới hạn bởi timer. Sau trần, raw có thể bị cắt khi thỏa điều kiện tuổi cắt và mọi group đã ack; dead letter vẫn còn nhưng `raw_id` có thể không tra được. **Phải chạy lại hoặc xử lý dead letter trong thời gian bảo vệ này.**

Sau dọn pin quá hạn, Lua chỉ `ZRANGE 0 0 WITHSCORES` trên ZSET đúng tài khoản. Pin có raw id nhỏ nhất ghim **cả phần từ millisecond đó tới hết stream**, không chỉ một raw entry; giữ toàn bộ millisecond để tránh so sequence 64-bit bằng số hoặc thứ tự từ điển. Pin mới có thể chặn cắt phần đuôi nhưng chỉ tới trần tuổi, không ghim vô hạn; replay thành công gỡ pin (xem [Chạy lại dead letter](#chạy-lại-dead-letter-s2-06c)). Không quét dead-letter, không có trần 1000 dead letter làm dừng trim toàn hệ thống. Sau đó cắt bằng `MINID ~ LIMIT 1000` mỗi nhịp (`TRIM_LIMIT`); macro node có thể giữ thêm một phần đuôi dưới mốc và backlog được cắt dần. Không cắt dead-letter hay chỉ mục.

Hàm `unpin(redis, accountId, rawId)` trong `channel/stream-trim.ts` dùng `ZREM`, dành cho S2-06c: có thể gỡ sớm khi mọi replay còn dùng raw đó đã bền/được giải quyết; nếu không gỡ, Lua tự dọn khi quá trần tuổi. Gỡ pin không xóa dead letter, entry đã replay có thể tiếp tục giữ để audit; gỡ quá sớm có thể mất raw cần replay. Dữ liệu dead letter từ bản thử dùng tên pin cũ hoặc chưa có chỉ mục pin cần được lập lại pin dưới tên mới trước khi bật consumer core và trim; PR này không có công cụ di chuyển dữ liệu cũ.

Tiến trình con chạy mỗi 60 giây sau khi consumer bắt đầu; dừng cùng con. Lỗi chỉ báo `stream_trim_failed`, không làm phiên thoát. Log chuẩn `stream.trim` ở mức info với mã `OK` và `count` là số entry cắt khi cắt được entry. Khi bị chặn, worker ghi mức warn **tối đa một lần mỗi giờ cho tài khoản trong tiến trình con**, dùng đồng hồ đơn điệu: mã `ZERO_BOUND`, `PINNED`, `UNCERTIFIED_CORE`, `UNKNOWN_PROGRESS` hoặc `MISSING_GROUP`; `count` là số nhịp bị chặn tích lũy từ cảnh báo trước (lần đầu là 1). Ngân sách cảnh báo dùng chung giữa các nguyên nhân; không log raw id, minId, nội dung hay payload. Cảnh báo không làm phiên thoát.

Tuổi cắt thường mặc định 72 giờ (`ZALO_STREAM_TRIM_AGE_HOURS`, số nguyên 1–720). Tuổi cắt và trần pin đều được chuyển tới child qua allowlist env, tách khỏi giới hạn timer. Giữ lâu tốn bộ nhớ Redis nhưng tăng cửa sổ chạy lại dead letter; hết cửa sổ pin không còn bảo đảm raw ở Redis. Sau S2-08, raw còn được lưu 30 ngày trong `channel_events_raw`.

Kiểm tra trong Docker:

```bash
docker compose exec redis valkey-cli XINFO STREAM zalo:events:<id>
docker compose exec redis valkey-cli XLEN zalo:events:<id>
```

## Chạy lại dead letter (S2-06c)

`zalo:events:dead` dùng chung, mỗi entry mang scope tin cậy của writer. `raw`/`event` có `error_code` (`unserializable`, `invalid_event`) và payload dạng tagged, không chạy lại trực tiếp. `rejection` có `rejection_code`, `raw_append_id` cùng `raw_id` (stream tài khoản) hoặc `raw_dead_id`.

| Kết cục                      | Ý nghĩa                                                       |
| ---------------------------- | ------------------------------------------------------------- |
| `replayed`                   | Đã ghi một event chuẩn hóa                                    |
| `already_replayed`           | Có marker, không ghi thêm                                     |
| `raw_only`                   | Sự kiện phụ chỉ lưu raw                                       |
| `still_rejected`             | Chuẩn hóa vẫn từ chối, kèm mã ổn định                         |
| `raw_missing`                | Raw không còn trong stream                                    |
| `raw_dead_lettered`          | Raw nằm trong dead letter                                     |
| `raw_mismatch`               | Header raw không khớp scope hoặc append id                    |
| `not_replayable`             | Raw/event có lỗi payload tất định                             |
| `invalid_entry`              | Header hoặc tham chiếu không hợp lệ                           |
| `cannot_replay_missing_self` | Thiếu cờ self và selfUid tin cậy; giữ pin để bổ sung ngữ cảnh |

Đây là **công cụ vận hành**: `--account` bắt buộc, tenantId và channel_kind lấy từ header dead letter, đã đối chiếu với raw cùng tài khoản; không suy scope từ payload. Hash `zalo:events:dead:replayed` có marker thành công theo raw (`raw:<account>:<raw_id>:<raw_append_id>`) và alias theo dead id. Lua ghi event và cả hai marker nguyên tử: mọi dead letter trùng cùng raw dùng chung một event, kể cả chạy song song hoặc retry mất reply. Chỉ marker event thành công mới khóa replay. `raw_only`, `still_rejected`, `invalid_entry` không ghi marker, giữ pin tới trần tuổi để sửa tay rồi thử lại. Marker cũ `raw_only`/`rejected:*` không chặn lần thử mới.

Công cụ dùng chính `Ingress.replay`, correlator và `drain`, không dựng lại đường chuẩn hóa. Hàm tái sử dụng nhận `selfUid` từ `account.selfUid` của phiên tin cậy (cùng nguồn với SessionWorker) và `sends` từ thông báo sendStarted/sendCompleted đã biết của caller; không suy selfUid hay externalMessageId từ payload. Cờ self trong raw vẫn được ưu tiên. Khi thiếu cả cờ lẫn selfUid, trả `cannot_replay_missing_self`, không ghi marker hoặc gỡ pin. Operator có thể cung cấp `--self-uid <uid>` (kiểm bằng schema shared) làm nguồn tin cậy; sau S2-07 sẽ lấy từ tài khoản trong DB. Không có tham số này và không có cờ self thì giữ `cannot_replay_missing_self`. CLI không có phiên đang chạy hay send context; với cờ self rõ ràng nhưng không có send context, tin vẫn là `other_device` tạm theo quy tắc drain hiện tại, lõi ghép bền nâng lại sau.

Sau khi event và marker theo raw đã bền, gỡ pin raw bằng ZREM idempotent; mọi dead letter trùng raw đã được giải quyết bởi marker chung. Chết sau append nhưng trước unpin: chạy lại tìm marker theo raw và gỡ pin, kể cả khi chọn dead id khác. Marker được kiểm trước khi đọc raw nên raw đã trim không gây `raw_missing` cho nhóm đã replay thành công. Không xóa entry, không ghi dead letter, không gửi tin Zalo, không đụng consumer group. Raw chưa replay có thể bị cắt sau `ZALO_STREAM_TRIM_AGE_HOURS` khi mọi group đã ack và pin quá trần `ZALO_DEAD_PIN_MAX_HOURS` → `raw_missing`.

Dev **chỉ tài khoản thử nghiệm**, xem trước rồi chạy thật; gateway có thể tiếp tục chạy:

```sh
make zalo-replay-dead ARGS="--account <uuid> --dry-run"
make zalo-replay-dead ARGS="--account <uuid>"
# Production, trong image runtime:
node dist/tools/replay-dead.js --account <uuid> --dry-run
node dist/tools/replay-dead.js --account <uuid>
```

Lặp `--id <dead id>` hoặc `--code <rejection code>` để lọc. Quét thông thường: `--limit` 1–1000 (mặc định 100) chỉ đếm `replayed`, `still_rejected`, `raw_only`, `cannot_replay_missing_self`; các kết cục khác vẫn được báo nhưng không chiếm limit. Mỗi lần quét tối đa 10.000 entry toàn stream, theo trang 100, cộng một entry nhìn trước để xác định còn dữ liệu. Dòng JSON cuối có `nextCursor` khi còn entry: chạy tiếp bằng `--after <nextCursor>` (exclusive); không truyền thì bắt đầu từ đầu. Cursor luôn là id cuối thực sự đã quét, kể cả entry tài khoản khác hoặc bị lọc, không phải cuối trang đã đọc. API trả mảng `ReplayResults` với thuộc tính `nextCursor` nếu còn dữ liệu.

Các `--id` chỉ định được kiểm tra đầy đủ (tối đa 1.000 id, không dùng chung `--after`); limit áp dụng cho quét thông thường. Id không tồn tại, khác tài khoản hoặc bị bộ lọc code loại sẽ có kết cục cảnh báo `skipped_unknown_id`, CLI thoát 3. Dry-run không ghi hay gỡ pin. Đầu ra JSON chỉ có dead id, kết cục, mã ổn định, event id nếu có, tổng số và cursor; không in payload, uid, tên, nội dung, cookie. Mã thoát: 0 xong (kể cả raw thiếu), 3 có id chỉ định bị bỏ qua, 64 sai tham số, 78 sai cấu hình, 2 Redis không sẵn sàng, 6 lỗi khác.

```sh
make zalo-replay-dead ARGS="--account <uuid> --after <nextCursor> --self-uid <uid> --dry-run"
```

## Tài khoản từ DB và phiên mã hóa (S2-07)

Chế độ DB bật khi có `DB_GATEWAY_PASSWORD`: dùng `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_GATEWAY_USER=spa_gateway`, `DB_POOL_MAX` (tùy chọn) và cấu hình `CRYPTO_MASTER_KEY_FILE`, `CRYPTO_MASTER_KEY_VERSION`, `CRYPTO_MASTER_KEYRING_FILE` chung với API/worker. Production bắt buộc DB và master key từ file. Chế độ file dev dùng `ZALO_ACCOUNTS`, `ZALO_CREDENTIALS_KEY_FILE` và `ZALO_DATA_DIR`, chỉ trong development/test; hai biến tài khoản/khóa file này phải bỏ trống khi dùng DB. Cấu hình đồng thời hai chế độ bị từ chối.

`gateway_list_channel_accounts()` trả scope và `desired_state` của các tài khoản active `zalo_personal`. Gateway đối soát lúc khởi động, mỗi 60 giây và khi nhận lệnh; lỗi liệt kê DB giữ nguyên tài khoản đang chạy. `MAX_ACCOUNTS` là giới hạn mỗi tiến trình (hằng trong config, không phải biến môi trường). Chỉ chạy **đúng một instance gateway**: chưa có bầu leader hay chia tài khoản giữa các instance.

S2-11 ghi outbox `channel_account.command`, relay phát `{ eventId, tenantId, type, version: 1, data: { channelAccountId, command } }` lên `t:<tenantId>:channel_account.command`; gateway dùng kết nối riêng `PSUBSCRIBE t:*:channel_account.command`. Kiểm schema, tenant kênh bằng tenant envelope, khử trùng eventId (tối đa 1000, 10 phút). `start`/`stop` chỉ yêu cầu đối soát ngay; `rescan` đối soát trước rồi chỉ chạy với tài khoản đang active + running thuộc đúng tenant. Relay có thể giao lặp (at-least-once khi đang kết nối); pub/sub mất lệnh lúc ngắt kết nối. Kết nối lại sẽ đối soát; **rescan bị mất phải được yêu cầu lại**.

Quét lại: dừng con và xả các ghi đang chờ → xóa `session_enc`, `session_key_version` trong `withTenant` (giữ `self_uid`) → chỉ xóa dấu `taken_over`, `qr_declined`, `unknown_terminal` trong quota store → xóa QR → đặt lại ngân sách restart và đăng nhập với `credentials: null`. Tài khoản `blocked` (hết ngân sách restart hoặc sai scope IPC) giữ nguyên: rescan bị từ chối, chỉ log `RESCAN_BLOCKED`, không xóa phiên hay khởi động lại. Gỡ: trigger DB đã xóa phiên ngay khi lifecycle thành removed; đối soát dừng con, bỏ slot và xóa QR. Quét Zalo khác `self_uid` đã gắn thì `account_mismatch`: từ chối ghi phiên, dừng con sai và chờ Chủ sở hữu quét lại. File dev cũng gắn `selfUid` trong JSON được mã hóa; file cũ chưa có uid nhận uid ở lần lưu đầu tiên. Xóa file phiên khi rescan vẫn giữ uid đã nạp trong bộ nhớ tiến trình.

QR chỉ nằm trong bộ nhớ trang dev và Redis `zalo:qr:<id>`, JSON `{ tenantId, image, expiresAt }`. TTL không dài hơn thời gian còn lại và `MAX_QR_TTL_MS` (5 phút). Xóa khi scanned/declined/expired/connected, con thoát, dừng, gỡ hoặc rescan; lỗi Redis chỉ log mã, không giết phiên. Không ghi ảnh QR vào log, file hay DB. API S2-11 kiểm tài khoản qua `withTenant` trước khi đọc key, so `tenantId` trong giá trị và trả `no-store`.

Phiên DB mã hóa AES-256-GCM bằng DEK có sẵn của tenant, binding `channel_accounts.session_enc:<id>`; gateway không tạo DEK. Cookie/imei/user agent chỉ giải mã để gửi IPC `start`, không đưa vào Redis, argv, env hay log. `ZALO_DATA_DIR` ở chế độ DB chỉ giữ quota và dấu kết thúc, không giữ phiên.

Trước S2-11, tạo tài khoản thử bằng `make migrate`, rồi `make psql` (spa_app, RLS). Tenant, branch, user và DEK phải có sẵn; thay placeholder bằng UUID hợp lệ, id tài khoản mới là UUID v7:

```sql
BEGIN;
SELECT set_config('app.tenant_id', '<tenant>', true);
INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
VALUES ('019a5000-0000-7000-8000-000000000001', '<tenant>', '<branch>', 'zalo_personal', '<user>');
COMMIT;
```

Sau đó `make zalo-spike`. Compose hiện tại cần được điều phối bổ sung cấu hình crypto chung và phụ thuộc Postgres healthy cho gateway trước khi dùng DB với khóa riêng; xem cấu hình production ở `deploy/server/README.md`.
