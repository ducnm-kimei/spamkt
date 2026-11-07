# Tài liệu kế hoạch

Brief gốc: [`docs/brief/brief-spa-marketing-2026-10-17.md`](../brief/brief-spa-marketing-2026-10-17.md). Thứ tự viết khuyến nghị: kiến trúc → ERD → user story (TEN, CH, INB trước) → wireframe → sprint plan → task từng sprint.

Trạng thái: `chưa có` / `nháp` / `chờ duyệt` / `đã duyệt`.

| Tài liệu | Đường dẫn | Trạng thái | Cập nhật lần cuối |
| --- | --- | --- | --- |
| Kiến trúc (kèm 12 quyết định) | [architecture.md](architecture.md) | đã duyệt | 2026-10-19 |
| ADR 0001 Zalo gateway (zca-js) | [adr/0001-zalo-gateway-zca.md](adr/0001-zalo-gateway-zca.md) | chấp nhận | 2026-10-19 |
| Báo cáo spike zca-js (từ workshopman-crm) | [../research/zca-spike/REPORT.md](../research/zca-spike/REPORT.md) | xong 08/10/2026 | 2026-10-17 |
| Báo cáo Web Push (từ WSM, đã chạy production) | [../research/web-push-wsm/REPORT.md](../research/web-push-wsm/REPORT.md) | xong 18/09/2026 | 2026-10-17 |
| ERD (S0 + S1: tổ chức, người dùng & quyền, nền tảng) | [erd.md](erd.md) | nháp (phần S1 chờ duyệt) | 2026-10-23 |
| Ma trận phân quyền (+ §4–§6 quyền hiệu lực, 403/404, chống leo thang) | [permissions.md](permissions.md) | nháp (§4–§6 chờ duyệt) | 2026-10-23 |
| User story: [TEN](user-stories/TEN-tenant-auth-rbac.md), [AUD](user-stories/AUD-audit-log.md), [ADM](user-stories/ADM-super-admin.md), [CH](user-stories/CH-zalo-channel.md), [INB](user-stories/INB-inbox.md) | user-stories/ | chờ duyệt (S1; S2: CH, INB, US-ADM-07) | 2026-11-02 |
| Wireframe: [đăng nhập](wireframes/login.md), [nhân viên](wireframes/staff.md), [role](wireframes/role-editor.md), [Super Admin](wireframes/admin-tenants.md) | wireframes/ | chờ duyệt (S1) | 2026-10-23 |
| Chuẩn hình ảnh: demo đã duyệt + đối chiếu với `apps/web`, [khung app](wireframes/app-shell.md) | [../design/README.md](../design/README.md), [reports/ui-demo-gap.md](reports/ui-demo-gap.md) | chờ duyệt (Q-29…Q-35) | 2026-11-08 |
| Kế hoạch sprint | [sprint-plan.md](sprint-plan.md) | nháp | 2026-11-02 |
| Task S0 | [tasks/S0.md](tasks/S0.md) | đã duyệt | 2026-10-19 |
| Task S1 | [tasks/S1.md](tasks/S1.md) | chờ duyệt | 2026-10-23 |
| Task S2 | [tasks/S2.md](tasks/S2.md) | chờ duyệt | 2026-11-02 |
| Definition of Done | [workflow/definition-of-done.md](workflow/definition-of-done.md) | đã duyệt | 2026-10-19 |
| Quy trình tự động (Claude + Codex) | [workflow/agent-workflow.md](workflow/agent-workflow.md) | đã duyệt | 2026-10-19 |
| Câu hỏi mở | [open-questions.md](open-questions.md) | Q-01…Q-26 (Q-14…Q-19 thêm cho S1, Q-21…Q-26 cho S2) + P-01…P-03 ở `permissions.md` §9 | 2026-11-02 |
