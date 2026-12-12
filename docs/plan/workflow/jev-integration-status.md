# Theo dõi tích hợp workflow + JEV

Nhánh tổng: `feat/wfcoc-jev`. Các increment được review và merge vào nhánh
tổng trước khi đề nghị tích hợp toàn bộ vào `dev`.

## Trạng thái

- Increment nền tảng default-off: PR #1845, đang review/tích hợp.
- Controller jobs, callback và tích hợp lane: chưa hoàn tất.
- Giữ/khôi phục native coordinator session: chưa hoàn tất.
- Planning barrier, phase/review/gate automation và plan repair: chưa hoàn tất.
- Provider SOL/reserve, quota ledger và canary E0/E1: chưa hoàn tất.

## Quy tắc kiểm chứng

Mỗi increment ghi lệnh kiểm chứng trên đúng SHA được review. Không bật JEV
cho target sản phẩm chỉ vì source đã merge vào nhánh tổng. Security review
và cổng merge hiện có vẫn áp dụng cho các PR con.
