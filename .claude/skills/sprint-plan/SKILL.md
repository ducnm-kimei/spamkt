---
name: sprint-plan
description: Lập hoặc cập nhật kế hoạch sprint và file task cho cook (docs/plan/sprint-plan.md, docs/plan/tasks/<sprint>.md) của spamkt từ user story. Dùng khi user yêu cầu kế hoạch sprint, roadmap, chia việc, tạo task cho sprint tiếp theo để chạy /cook.
---

# Kế hoạch sprint và task

## Đầu vào

User story trong `docs/plan/user-stories/` (thiếu thì đề nghị chạy `user-story` trước), `architecture.md`, `erd.md`, `permissions.md`, lộ trình §14.

## `sprint-plan.md`

Bảng Sprint · Giai đoạn §14 · Mục tiêu demo được · Story ID · Phụ thuộc; cổng qua giai đoạn; rủi ro; backlog Phase 2. Sprint là nhóm task chạy bằng `make cook T=<sprint>`, không phải khung thời gian.

## `tasks/<sprint>.md` (đầu vào của cook)

Theo đúng khuôn của `tasks/S0.md`:
- Dòng đầu: sprint, nhánh tích hợp `dev`, liên kết quy trình + DoD; **chế độ merge** (`auto` | `owner`).
- Bảng: ID (`S<n>-NN`) · Task · Phụ thuộc · Vùng nhạy cảm · Trạng thái (`todo`).
- Mỗi task một mục: **Tham chiếu** (story ID, mục architecture/ERD), **Skill**, **Phạm vi**, **Ngoài phạm vi**, **Tiêu chí xong** (lệnh kiểm chứng, test bắt buộc).
- Task đủ nhỏ để tách thành ≤ 3 PR theo `agent-workflow.md` §2a. Thứ tự: migration/schema → repository → service/API → frontend.
- Task cần thiết bị thật, tài khoản Zalo thật hoặc quyết định của chủ dự án thì ghi rõ trong "Tiêu chí xong" là chủ dự án xác nhận.
- Tạo nhãn `sprint:S<n>` trên GitHub nếu chưa có.
