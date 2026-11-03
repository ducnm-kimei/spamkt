# Bảo trì phân vùng production

Cài cả hai cặp unit trong `systemd/`: `spamkt-audit-partitions.service/.timer` (migration 0005) và `spamkt-tenant-partitions.service/.timer` (migration 0034). Hai timer chạy hằng ngày lúc 00:15 UTC, có độ trễ ngẫu nhiên tối đa 10 phút và chạy bù sau khi khởi động (`Persistent=true`). Hai service độc lập: audit lỗi không bỏ qua việc gia hạn phân vùng chat.

1. Sao chép cả bốn file vào `/etc/systemd/system/`, thay `<compose network>` trong hai service bằng mạng Compose của DB.
2. Tạo `/etc/spamkt/audit-partitions.env`, chủ sở hữu root, quyền `0600`, chứa `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER=spa_migrator`, `PGPASSWORD`. Cả hai service dùng file này; không ghi thông tin đăng nhập vào unit hay repository.
3. Chạy `systemctl daemon-reload`, rồi `systemctl enable --now spamkt-audit-partitions.timer spamkt-tenant-partitions.timer`.
4. Giám sát trạng thái `failed` của **từng** service làm hai cảnh báo độc lập. Xem log bằng `journalctl -u spamkt-audit-partitions -u spamkt-tenant-partitions`. Xác nhận cả hai timer hoạt động bằng `systemctl list-timers`.

Hai service chỉ kết nối DB đang chạy, không bật DB. Audit tạo tháng UTC hiện tại đến +3; raw tạo thêm tháng trước để nhận Redis backlog qua ranh giới tháng. Không có phân vùng mặc định. Runway chỉ đếm tương lai từ tháng được kiểm; thêm tháng trước không đổi runway hiện tại là 3. Timeout khóa chỉ cảnh báo và lần chạy sau thử lại; runway dưới 2, thiếu hàm, lỗi kết nối hoặc phân vùng sai hình dạng làm service tương ứng lỗi. S2-10 sẽ bổ sung gỡ phân vùng raw hết hạn; hiện chưa xóa dữ liệu.

Trong dev, `make audit-partitions` và `make audit-partitions-check` chạy audit trước khi kiểm/gọi hàm tenant. DB mới có 0005 vẫn gia hạn audit rồi báo thiếu 0034 với mã 5. Mã tổng hợp lấy giá trị lớn nhất: 6 lỗi bảo trì khác, 5 thiếu migration, 4 lỗi đăng nhập, 3 runway dưới ngưỡng, 2 mất kết nối, 0 ổn.

## Role Zalo gateway (S2-07a)

Trước khi chạy migration 0037, chạy `deploy/docker/postgres/init/010-roles.sh` trong container Postgres bằng tài khoản bootstrap, với `SPA_GATEWAY_PASSWORD` được cấp từ secret production (script cũng cần các biến mật khẩu role còn lại). Nếu bootstrap thủ công, phải tạo `spa_gateway` với LOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE, NOREPLICATION, INHERIT, không membership hay sở hữu object, cấp CONNECT và USAGE schema public như script. Sau đó mới chạy migration để cấp quyền cột và EXECUTE; không lưu mật khẩu vào repository hoặc dòng lệnh.
