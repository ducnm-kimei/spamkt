---
name: docs
description: Điều phối bộ tài liệu kế hoạch của repo spamkt trong docs/plan/ (init khung, xem trạng thái, kiểm tra độ phủ so với brief). Dùng khi user gõ /docs init|status|check, hoặc hỏi "tài liệu dự án đến đâu rồi", "dựng bộ docs", "kiểm tra docs có khớp brief không". Không dùng cho Claude Docs online.
argument-hint: init | status | check
---

# Bộ tài liệu dự án

Brief gốc: `docs/brief/brief-spa-marketing-2026-10-17.md` (chỉ đọc). Mọi tài liệu sinh ra nằm trong `docs/plan/`. Mỗi loại tài liệu có skill riêng quy định nội dung; skill này chỉ dựng khung, theo dõi và kiểm tra.

| Tài liệu | Đường dẫn | Skill viết nội dung |
| --- | --- | --- |
| Kiến trúc | `docs/plan/architecture.md`, `docs/plan/adr/` | `architecture` |
| ERD | `docs/plan/erd.md` | `erd` |
| Phân quyền | `docs/plan/permissions.md` | `user-story` (module TEN) |
| User story | `docs/plan/user-stories/<MÃ>-*.md` | `user-story` |
| Wireframe | `docs/plan/wireframes/*.md` | `wireframe` |
| Kế hoạch sprint, task | `docs/plan/sprint-plan.md`, `docs/plan/tasks/<sprint>.md` | `sprint-plan` |
| Câu hỏi mở | `docs/plan/open-questions.md` | (skill này) |

Đọc `$ARGUMENTS` để chọn chế độ. Không có đối số thì chạy `status`.

## `init`: dựng khung

1. Tạo các thư mục trong bảng trên nếu chưa có. **Không ghi đè file đã có nội dung.**
2. Cập nhật `docs/plan/README.md` (bảng Tài liệu · Đường dẫn · Trạng thái · Cập nhật lần cuối).
3. Tạo file khung (chỉ heading + một dòng `> TODO` dưới mỗi heading): `erd.md`; `user-stories/` một file cho mỗi mã module Phase 1 trong skill `user-story`; `wireframes/` theo danh sách màn chính trong skill `wireframe`.
4. Báo lại danh sách file đã tạo và đề xuất bước tiếp theo. Không tự viết nội dung đầy đủ trừ khi user yêu cầu.

## `status`: trạng thái

Quét `docs/plan/`, xác định trạng thái từng tài liệu (file thiếu = `chưa có`; còn `> TODO` = `nháp`; có dòng `Trạng thái: đã duyệt` = `đã duyệt`), cập nhật bảng trong `README.md`, rồi tóm tắt: đã xong gì, còn thiếu gì, nên làm gì tiếp.

## `check`: kiểm tra độ phủ so với brief

Báo cáo (không tự sửa):

- **Phạm vi Phase 1:** mọi hạng mục Phase 1 ở §1 có ít nhất một user story.
- **ERD:** mọi bảng ở §12 có trong `erd.md`; bảng nào thiếu `tenant_id`, thiếu `branch_id` khi thuộc cơ sở; `messages` có partition + unique chống trùng.
- **Phân quyền:** mọi quyền trong ma trận §5 có trong `permissions.md`; quy tắc custom role §5 có story.
- **Bất biến:** đối chiếu tài liệu với 10 bất biến trong `CLAUDE.md`; đặc biệt đường gửi tin bỏ qua hàng đợi, push/realtime không lọc quyền, dữ liệu da/sức khỏe không log khi xem.
- **Nhất quán:** story ID được sprint plan, task và wireframe dẫn chiếu có tồn tại; dẫn chiếu `§x` đúng mục brief.
- **Phase:** tính năng Phase 2 lọt vào tài liệu Phase 1.
- **Câu hỏi mở:** gom các mục "Câu hỏi mở" trong các file vào `open-questions.md` (chỉ thêm).

Kết thúc bằng danh sách lỗi xếp theo mức độ, mỗi lỗi kèm file và skill đề xuất để sửa.
