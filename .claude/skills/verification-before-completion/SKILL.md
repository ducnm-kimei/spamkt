---
name: verification-before-completion
description: Kiểm chứng trước khi báo xong ở spamkt - chạy lệnh make đúng phạm vi trên head hiện tại, đọc output, rồi mới khẳng định. Dùng trước khi nói "xong", "đã sửa", "test xanh", trước khi commit, mở PR, merge, báo cáo chủ dự án, hoặc khi nhận báo cáo thành công từ Codex/agent con.
---

# Kiểm chứng trước khi báo xong

Luật sắt 1 trong `docs/plan/workflow/engineering-rules.md`: **không khẳng định gì khi chưa có bằng chứng mới**. Chưa chạy lệnh trong lượt này thì chưa được nói nó xanh.

## Cổng năm bước

Trước mọi khẳng định về trạng thái:

1. **Xác định**: lệnh nào chứng minh khẳng định này (bảng §3 của `engineering-rules.md`).
2. **Chạy**: lệnh đầy đủ, trên head hiện tại, trong đúng project Compose (kiểm `COMPOSE_PROJECT_NAME` trước khi `make` trong worktree).
3. **Đọc**: mã thoát, số test lỗi, dòng lỗi đầu tiên. Log dài thì `tail`/`grep`, không đoán từ vài dòng đầu.
4. **Đối chiếu**: output có đúng là chứng minh khẳng định không. Không thì nói trạng thái thật kèm bằng chứng.
5. **Rồi mới nói**: kèm lệnh và kết quả rút gọn (ví dụ `make test: 412 passed, 0 failed (head 3f2a1c9)`).

## Hay sai ở spamkt

| Khẳng định | Chưa đủ | Đủ |
| --- | --- | --- |
| Test xanh | chạy một file test; lượt chạy trên commit trước | lệnh đúng phạm vi trên head hiện tại; chạm DB/quyền/cách ly → toàn bộ `make test` (gồm `test-sql`, `test-migrate-gate`) |
| Migration ổn | `make test` của gói | `make migrate` (catalog gate) trên DB đã có migration cũ, rồi `make test` |
| API/client khớp | `make gen` chạy được | `make gen-check` không diff |
| Build được | `make lint` sạch | `make web-build`; đổi Dockerfile/phụ thuộc/tsconfig → `make build-images` |
| Đã sửa lỗi | code đã đổi | test tái hiện đỏ trước, xanh sau |
| Codex/agent làm xong | báo cáo "success" | `git diff --stat` khớp phạm vi + chạy lại kiểm chứng phần quan trọng |
| Đủ tiêu chí | test xanh | đối chiếu từng tiêu chí xong của task/phase: đạt/không |
| Sẵn sàng merge | review sạch | `cook-local-ci.sh` xanh trên head + `cook-merge-check.sh` in `OK #<PR>` |

## Dấu hiệu dừng

"chắc", "có vẻ", "hẳn là"; vui mừng trước khi chạy lệnh ("Xong!", "Ổn rồi"); sắp commit/push/merge mà chưa kiểm; tin báo cáo của agent; kiểm một phần rồi suy ra cả phần. Gặp một trong số đó: quay lại bước 1.

## Khi không chạy được

Sandbox của Codex không có Docker, Docker không trả lời 30 giây, hết bộ nhớ: ghi đúng **"chưa chạy `<lệnh>`, vì `<lý do>`"** vào báo cáo/mô tả PR. Không bỏ trống ô kiểm, không đánh dấu `[x]` cho bước chưa chạy. Lỗi hạ tầng thì báo, không đoán (memory: không chạy tải dd/fsync, chỉ một lượt local CI tại một thời điểm).

## Trong mô tả PR

Mục "Đã kiểm chứng" ghi **lệnh + kết quả + head** cho từng dòng, kèm lần đỏ của test tái hiện nếu là sửa lỗi. Ô chưa chạy để trống và ghi lý do.
