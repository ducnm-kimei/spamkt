# Bảo trì phân vùng production

Cài cả hai cặp unit trong `systemd/`: `spamkt-audit-partitions.service/.timer` (migration 0005) và `spamkt-tenant-partitions.service/.timer` (migration 0038). Hai timer chạy hằng ngày lúc 00:15 UTC, có độ trễ ngẫu nhiên tối đa 10 phút và chạy bù sau khi khởi động (`Persistent=true`). Hai service độc lập: audit lỗi không bỏ qua việc gia hạn phân vùng chat.

1. Sao chép cả bốn file vào `/etc/systemd/system/`, thay `<compose network>` trong hai service bằng mạng Compose của DB.
2. Tạo `/etc/spamkt/audit-partitions.env`, chủ sở hữu root, quyền `0600`, chứa `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER=spa_migrator`, `PGPASSWORD`. Cả hai service dùng file này; không ghi thông tin đăng nhập vào unit hay repository.
3. Chạy `systemctl daemon-reload`, rồi `systemctl enable --now spamkt-audit-partitions.timer spamkt-tenant-partitions.timer`.
4. Giám sát trạng thái `failed` của **từng** service làm hai cảnh báo độc lập. Xem log bằng `journalctl -u spamkt-audit-partitions -u spamkt-tenant-partitions`. Xác nhận cả hai timer hoạt động bằng `systemctl list-timers`.

Hai service chỉ kết nối DB đang chạy, không bật DB. Audit tạo tháng UTC hiện tại đến +3; raw tạo thêm tháng trước để nhận Redis backlog qua ranh giới tháng. Không có phân vùng mặc định. Runway chỉ đếm tương lai từ tháng được kiểm; thêm tháng trước không đổi runway hiện tại là 3. Timeout khóa chỉ cảnh báo và lần chạy sau thử lại; runway dưới 2, thiếu hàm, lỗi kết nối hoặc phân vùng sai hình dạng làm service tương ứng lỗi.

Trong dev, `make audit-partitions` và `make audit-partitions-check` chạy audit trước khi kiểm/gọi hàm tenant. DB mới có 0005 vẫn gia hạn audit rồi báo thiếu 0038 với mã 5. Mã tổng hợp lấy giá trị lớn nhất: 6 lỗi bảo trì khác, 5 thiếu migration, 4 lỗi đăng nhập, 3 runway dưới ngưỡng, 2 mất kết nối, 0 ổn.

## Dọn sự kiện Zalo thô (S2-10)

Chỉ gỡ phân vùng tháng của `channel_events_raw` khi cận trên ≤ thời điểm chạy trừ số ngày lưu **và** ≤ đầu tháng UTC trước. Không bao giờ gỡ tháng trước, tháng hiện tại hay tương lai; `messages` không bị đụng tới. Mặc định một dòng sống ít nhất 30 ngày, nhiều nhất khoảng 62 ngày, cộng một chu kỳ timer.

Cấu hình bằng tham số thứ ba trong `ExecStart` (`tenant_partitions_maintenance(2, false, 30)`), hoặc `RAW_EVENTS_RETENTION_DAYS` trong dev, phạm vi 30–90 ngày; dài hơn cần quyết định của chủ dự án. Chạy migration 0038 trước khi cài unit mới; unit cũ gọi `tenant_partitions_maintenance(2)` vẫn chạy với mặc định 30 ngày. Cài unit mới trước migration sẽ làm psql trả mã 1 vì thiếu hàm ba tham số; giá trị ngoài 30–90 trả SQLSTATE 22023.

Hàm dùng cùng khóa advisory với ensure (chờ tối đa 5 phút), rồi `lock_timeout` 3 giây. Gỡ phân vùng cần ACCESS EXCLUSIVE trên bảng cha, ingest raw có thể chờ tối đa 3 giây; timeout khi gỡ chỉ WARNING, không gỡ phần nào và lần chạy sau thử lại. Dữ liệu đã gỡ không thể khôi phục. Cả maintenance và check-only báo ALERT (SQLSTATE 55000) nếu còn phân vùng đủ điều kiện gỡ tại `at = now() - interval '1 month'`: cận trên ≤ `least(at - retention_days, date_trunc('month', at) - interval '1 month')`, tính UTC. Đây là ngưỡng trễ một tháng lịch: timeout vừa xảy ra chỉ WARNING, nhưng dữ liệu hết hạn tồn tại qua ngưỡng này làm `make audit-partitions-check` trả 6 và unit systemd failed. Với `psql -c` đang dùng, lỗi SQL dưới `ON_ERROR_STOP` trả 1 (mã 3 áp dụng cho lỗi trong script `-f`, không phải lệnh này).

`ZALO_DEAD_PIN_MAX_HOURS` bị giới hạn 1–720 giờ (24 × 30 ngày lưu tối thiểu), mặc định 168 giờ, kể cả khi cấu hình DB lưu lâu hơn: raw tới muộn hơn tháng đã gỡ vào dead letter lõi `invalid_data` (23514); bản ghi event được xử lý riêng, tin nhắn nằm trong `messages`. Trong dev, `make audit-partitions` có gỡ raw hết hạn; `make audit-partitions-check` không bao giờ gỡ. Cấu hình retention sai chỉ làm nhánh tenant thất bại (mã tổng hợp 6), audit vẫn được gia hạn; check-only dùng mặc định 30 nếu giá trị sai để không che cảnh báo runway (mã 3).

## Role Zalo gateway (S2-07a)

Trước khi chạy migration 0037, chạy `deploy/docker/postgres/init/010-roles.sh` trong container Postgres bằng tài khoản bootstrap, với `SPA_GATEWAY_PASSWORD` được cấp từ secret production (script cũng cần các biến mật khẩu role còn lại). Nếu bootstrap thủ công, phải tạo `spa_gateway` với LOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE, NOREPLICATION, INHERIT, không membership hay sở hữu object, cấp CONNECT và USAGE schema public như script. Sau đó mới chạy migration để cấp quyền cột và EXECUTE; không lưu mật khẩu vào repository hoặc dòng lệnh.

# Zalo gateway (S2-07)

Trước migration 0037, tạo `spa_gateway` theo `010-roles.sh`: `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT`, không membership, không sở hữu object; chỉ `CONNECT` database và `USAGE` schema public trước khi migration cấp quyền cột và hàm liệt kê. Mật khẩu runtime chỉ trong env file riêng của gateway, chủ root, mode `0600`; không cấp cho API/worker, không đưa vào image hay repository. Bootstrap cấp mật khẩu qua secret, không qua dòng lệnh.

Gateway dùng cùng master key và keyring với API/worker: production chỉ đặt `CRYPTO_MASTER_KEY_FILE` (Compose secret, chỉ mount cho api, worker, gateway), `CRYPTO_MASTER_KEY_VERSION` và `CRYPTO_MASTER_KEYRING_FILE` khi cần khóa cũ. Không dùng master key inline. Bảo vệ file secret theo `docs/plan/crypto-key-lifecycle.md` §2; đổi key/version/keyring đồng bộ cho cả ba service.

Cấp DB bằng `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_GATEWAY_USER=spa_gateway`, `DB_GATEWAY_PASSWORD`; bỏ `ZALO_ACCOUNTS` và `ZALO_CREDENTIALS_KEY_FILE`. Gateway phải chờ Postgres healthy. Gắn volume bền `ZALO_DATA_DIR` cho quota và dấu kết thúc, không chứa phiên DB. Chỉ chạy **một instance gateway**. Redis phải truy cập được cho streams, QR có TTL và pub/sub lệnh trên kết nối riêng; mất pub/sub thì đối soát bù start/stop, rescan phải yêu cầu lại. Không mở trang dev QR ra mạng production.

## Object storage production (S21-02)

Kho S3-compatible dùng chung cho **api và worker** (logo thương hiệu, media, xuất/nhập dữ liệu, ảnh lâm sàng). Logo được trình duyệt tải thẳng lên kho bằng form POST có chữ ký (key `tenants/<tenant_id>/branding/uploads/<uuid>`, tối đa 1 MiB, slot hết hạn sau 5 phút). Compose dev dùng MinIO; production dùng kho đặt tại Việt Nam, cấu hình bằng các biến sau (quy tắc nằm ở `apps/api/src/platform/config/storage.ts`). Một bucket **private** dùng chung cho mọi loại dữ liệu trên, không chỉ logo.

| Biến | Ý nghĩa |
| --- | --- |
| `STORAGE_ENDPOINT` | Địa chỉ nội bộ api/worker → kho (phải với tới được) |
| `STORAGE_PUBLIC_ENDPOINT` | Origin `https` mà **trình duyệt** với tới; được ghi vào slot upload. Production ép `https` |
| `STORAGE_BUCKET` | Bucket **private**, tạo sẵn, dùng chung cho api và worker |
| `STORAGE_ACCESS_KEY_ID` | Access key |
| `STORAGE_SECRET_ACCESS_KEY_FILE` | Đường dẫn file secret (xem dưới). Không dùng biến inline ở production |
| `STORAGE_REGION` | Khớp nhà cung cấp; mặc định `us-east-1`. Không thuộc nhóm "đủ năm biến" nhưng phải đúng với nhà cung cấp |

Quy tắc đủ/thiếu:

- Đặt đủ năm biến đầu hoặc không đặt biến nào. Đặt một phần thì kiểm tra cấu hình thất bại và **cả api lẫn worker** từ chối khởi động, ở mọi môi trường.
- **Worker production bắt buộc có đủ `STORAGE_*`**: không đặt biến nào thì worker từ chối khởi động (`config.module.ts`).
- Chỉ vai trò **api** mới chạy được khi không đặt biến nào: lúc đó API branding trả 503 `STORAGE_UNAVAILABLE`. Đây không phải cấu hình production hợp lệ vì worker sẽ không chạy.

File secret `STORAGE_SECRET_ACCESS_KEY_FILE`: là Compose secret mount cho **api và worker** (không mount cho service khác), nội dung là secret key, một dòng, tối đa 1024 byte. Container api/worker chạy bằng `USER node` (`deploy/docker/api.Dockerfile`), không phải root, nên theo `docs/plan/crypto-key-lifecycle.md` §2 file trên host phải mode `0400` và **chủ là user chạy api** (uid của `node` trong image), không phải root. File chủ root mode `0600` sẽ không đọc được trong container, `readSecretFile` báo `unreadable: missing or not a regular file` và tiến trình không khởi động. Không đưa vào image, không commit, không đặt trong thư mục repository.

### CORS ở bucket

`STORAGE_CORS_ORIGINS` chỉ là cấu hình MinIO dev (`compose.yaml`), API không đọc. Ở production đặt CORS trên bucket hoặc ở nhà cung cấp:

- Origin: origin chính xác của từng tenant (`https://<tenant>.<root-domain>`, `<root-domain>` = `TENANT_ROOT_DOMAIN`) hoặc wildcard một cấp `https://*.<root-domain>`. **Không dùng `*` cho origin.**
- **Tên miền riêng của tenant** (`tenant_domains`) không nhất thiết nằm dưới `TENANT_ROOT_DOMAIN`, nên wildcard của root domain không phủ chúng: thêm **từng origin tên miền riêng** (`https://<custom-domain>`) vào CORS khi tenant được gắn tên miền đó.
- Method: `POST`.
- Header cho phép: mọi header mà form upload cần (trình duyệt tự đặt `Content-Type` multipart).
- Bucket giữ private, không bật public-read.

Cú pháp cấu hình CORS phụ thuộc nhà cung cấp. Repo chưa chọn nhà cung cấp cụ thể: đây là câu hỏi cho chủ dự án.

### Tự kiểm

Dùng placeholder, chạy từ máy ngoài mạng nội bộ.

1. Preflight (kiểm CORS chính xác nhất, vì một số nhà cung cấp không trả header CORS ở phản hồi 4xx của POST thiếu field, nên chỉ kiểm POST dễ gây hiểu nhầm):

```
curl -i -X OPTIONS "https://<storage-public-host>/<bucket>" \
  -H "Origin: https://<tenant>.<root-domain>" \
  -H "Access-Control-Request-Method: POST"
```

Phản hồi phải là 2xx và có `Access-Control-Allow-Origin` đúng origin đã gửi cùng `Access-Control-Allow-Methods` gồm `POST`. Lặp lại với origin của từng tên miền riêng.

2. POST thiếu field:

```
curl -i -X POST "https://<storage-public-host>/<bucket>" -H "Origin: https://<tenant>.<root-domain>"
```

Kho trả 4xx là bình thường; nếu có `Access-Control-Allow-Origin` đúng origin thì tốt, nếu thiếu mà preflight đã đạt thì chưa kết luận CORS sai. Kiểm thêm DNS và TLS (chuỗi chứng chỉ hợp lệ) của `<storage-public-host>` từ ngoài mạng nội bộ.

### Mã lỗi trên giao diện

| Mã UI | Nghĩa | Kiểm gì |
| --- | --- | --- |
| `unreachable` | `fetch` tới kho lỗi trước khi có phản hồi | DNS, TLS, cổng, CORS. Xem Network tab; che phần query ký trước khi gửi cho ai |
| `rejected` | Kho trả 4xx | Policy quá 5 phút, `Content-Type` không khớp, file vượt 1 MiB, sai region hoặc chữ ký |
| `storageServer` | Kho trả 5xx | Tình trạng của kho / nhà cung cấp |
| `storageDown` | API trả 503 `STORAGE_UNAVAILABLE` | Thiếu hoặc sai `STORAGE_*`, bucket chưa tạo, API không với tới `STORAGE_ENDPOINT`. Log API `storage degraded` chỉ có loại lỗi và status |

### Lưu ý

- Object có thể đã được ghi dù CORS chặn trình duyệt đọc phản hồi, nên có thể còn rác trong `tenants/<tenant_id>/branding/uploads/`. Chưa có việc dọn rác (ngoài phạm vi phase này).
- Không dán URL đã ký, `fields` hay key vào ticket hoặc log.
- Chưa có thông tin server thật; tài liệu này không khẳng định nguyên nhân gốc của lỗi nào.
