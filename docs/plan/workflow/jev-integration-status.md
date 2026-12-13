# Theo dõi tích hợp workflow + JEV

Nhánh tổng: `feat/wfcoc-jev`. Các increment được review và merge vào nhánh
tổng trước khi đề nghị tích hợp toàn bộ vào `dev`.

## Trạng thái

- Increment nền tảng default-off: PR #1845 đã merge vào nhánh tổng
  tại `8d85a7b4`, qua cổng R3 và security review độc lập.
- Usage native OpenCode: PR #1848 đã merge vào nhánh tổng. Receipt chỉ giữ
  usage/cost dạng số và hash ID, không chứa prompt hay payload sự kiện tùy ý.
- PR con #1856 tập hợp controller/runtime và production/trial từ các nhánh
  `feat/jev-controller-runtime`, `feat/jev-production-runtime` để review rồi
  gộp về `feat/wfcoc-jev`. PR tổng duy nhất vào `dev` là #1847.
- Mã đã có: supervised jobs, callback runner/lane, planning barrier, native
  SID resume/park/disposal, plan repair nguyên tử, báo lỗi model bền vững,
  publication ràng buộc grant/review/helper và trial task trên nhánh tính năng.
- Các sửa hồi quy bổ sung: trial không rơi về production; bảo vệ helper và
  Python bytecode; không lưu secret trong job intent; dọn mọi process group
  cùng session trước receipt kết thúc; receipt retry bao quát toàn phase;
  model coordinator ghim riêng, không thay model writer/reviewer.
- Live demo #1857 đã tạo/review/đóng, không merge. Native canary đã chứng minh
  resume/memory/disposal; hướng dẫn và giới hạn trong `scripts/wfcoc/jev/README.md`.
- Chưa đủ điều kiện release: full merge/task/sprint E2E và phép đo E0/E1 chưa
  hoàn tất (`live_merge_e2e_qualified: false`). SOL writer/reserve vẫn chưa
  được qualification. Kết quả fixture không thay thế lượt S11 live.

## Quy tắc kiểm chứng

Mỗi increment ghi lệnh kiểm chứng trên đúng SHA được review. Không bật JEV
cho target sản phẩm chỉ vì source đã merge vào nhánh tổng. Security review
và cổng merge hiện có vẫn áp dụng cho các PR con.
