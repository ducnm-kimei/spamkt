# Theo dõi tích hợp workflow + JEV

Nhánh tổng: `feat/wfcoc-jev`. Các increment được review và merge vào nhánh
tổng trước khi đề nghị tích hợp toàn bộ vào `dev`.

## Trạng thái

- Increment nền tảng default-off: PR #1845 đã merge vào nhánh tổng
  tại `8d85a7b4`, qua cổng R3 và security review độc lập.
- Increment usage native OpenCode: nối dispatcher → wrapper → receipt,
  đang triển khai/kiểm chứng. Chỉ xuất trường usage/cost dạng số và hash ID;
  không đưa prompt hay payload sự kiện tùy ý vào receipt. Chưa phải hạch toán
  tự động cho toàn bộ coordinator hoặc tất cả provider attempt.
- Controller jobs, callback và tích hợp lane: chưa hoàn tất.
- Giữ/khôi phục native coordinator session: chưa hoàn tất.
- Planning barrier, phase/review/gate automation và plan repair: chưa hoàn tất.
- Provider SOL/reserve, quota ledger và canary E0/E1: chưa hoàn tất.

## Quy tắc kiểm chứng

Mỗi increment ghi lệnh kiểm chứng trên đúng SHA được review. Không bật JEV
cho target sản phẩm chỉ vì source đã merge vào nhánh tổng. Security review
và cổng merge hiện có vẫn áp dụng cho các PR con.
