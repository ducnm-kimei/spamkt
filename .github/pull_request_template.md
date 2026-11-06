## Tóm tắt

<!-- 1–3 câu: PR này làm gì và vì sao. Ví dụ: "Thêm bảng tenants/branches kèm RLS để mọi dữ liệu tách theo chuỗi spa (S0-02a)." -->

Task: <!-- S0-02a, liên kết docs/plan/tasks/S0.md --> · Story/ADR: <!-- US-TEN-05, ADR trong architecture.md §8 -->
Quy mô: <!-- N file viết tay, +X/−Y dòng (không tính file sinh tự động) --> · Vùng nhạy cảm: <!-- không / RLS / mã hóa / phân quyền / Zalo / … -->

## Cách review

<!-- Thứ tự đọc file và 2–5 điểm cần chú ý nhất -->
1. 
2. 

## Đã kiểm chứng

<!-- Mỗi dòng: lệnh + kết quả + head đã chạy. Bước chưa chạy: để trống ô và ghi "chưa chạy, vì …" (engineering-rules.md). -->
- [ ] `make test`: <!-- vd: 412 passed, 0 failed (head 3f2a1c9) -->
- [ ] `make lint`: <!-- sạch / … -->
- [ ] `make gen-check` không diff (nếu có OpenAPI/schema)
- [ ] `make migrate` trên DB đã có migration cũ (nếu có migration)
- [ ] `make web-check` / `make web-build` (nếu có thay đổi web)
- [ ] `make build-images` (nếu đổi Dockerfile, phụ thuộc, tsconfig)
- [ ] Sửa lỗi: test tái hiện đỏ trước khi sửa: <!-- tên test + dòng lỗi --> · nguyên nhân gốc: <!-- 1 câu -->

## Rủi ro và cách hoàn tác

<!-- Điều gì có thể hỏng; hoàn tác bằng revert PR, migration có down không -->

## Definition of Done

- [ ] ≤ 8 file và ≤ 400 dòng viết tay (không tính test), chỉ một việc
- [ ] Không vi phạm bất biến nào trong `CLAUDE.md`
- [ ] Truy cập dữ liệu tenant chỉ qua `withTenant`; bảng mới có RLS + FORCE + policy cùng migration
- [ ] Repository/endpoint mới có đủ 4 ca test phân quyền
- [ ] Không log cookie Zalo, token, secret, SĐT đầy đủ, dữ liệu da/sức khỏe
- [ ] Không gọi Zalo thật trong test (dùng `FakeChannel`)
- [ ] Tài liệu đã cập nhật nếu hành vi khác story/ADR/ERD
- [ ] Chạm vùng nhạy cảm → đã gắn nhãn `needs-owner`

## File sinh tự động (không cần review)

<!-- Liệt kê, hoặc ghi "không có" -->

## Việc phát sinh

<!-- Việc phát hiện ngoài phạm vi, không làm trong PR này -->

## Quy trình

<!-- planner: codex | claude-fallback · thời gian/token bước Codex · số vòng sửa · kết quả review -->
