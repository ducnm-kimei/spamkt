# Tài liệu kế hoạch

Brief gốc: [`docs/brief/brief-spa-marketing-2026-10-17.md`](../brief/brief-spa-marketing-2026-10-17.md). Thứ tự viết khuyến nghị: kiến trúc → ERD → user story (TEN, CH, INB trước) → wireframe → sprint plan → task từng sprint.

Trạng thái: `chưa có` / `nháp` / `chờ duyệt` / `đã duyệt`.

| Tài liệu | Đường dẫn | Trạng thái | Cập nhật lần cuối |
| --- | --- | --- | --- |
| Kiến trúc (kèm 13 quyết định, §9 app khách S10) | [architecture.md](architecture.md) | nền tảng đã duyệt; thiết kế S10 đề xuất (ADR 0002) | 2026-12-05 |
| ADR 0001 Zalo gateway (zca-js) | [adr/0001-zalo-gateway-zca.md](adr/0001-zalo-gateway-zca.md) | chấp nhận | 2026-10-19 |
| Quyết định chủ dự án: app khách D1–D12 | [decisions/2026-12-05-customer-app.md](decisions/2026-12-05-customer-app.md) | đã duyệt (nguồn chuẩn phạm vi S10) | 2026-12-05 |
| ADR 0002 App khách hàng (PWA, phiên riêng, kênh app) | [adr/0002-customer-app.md](adr/0002-customer-app.md) | đề xuất; phạm vi theo D1–D12 đã duyệt | 2026-12-05 |
| Báo cáo spike zca-js (từ workshopman-crm) | [../research/zca-spike/REPORT.md](../research/zca-spike/REPORT.md) | xong 08/10/2026 | 2026-10-17 |
| Báo cáo Web Push (từ WSM, đã chạy production) | [../research/web-push-wsm/REPORT.md](../research/web-push-wsm/REPORT.md) | xong 18/09/2026 | 2026-10-17 |
| Báo cáo nghiên cứu và kế hoạch PWA khách S10 | [reports/customer-pwa-plan.md](reports/customer-pwa-plan.md) | báo cáo kế hoạch; thiết kế/nháp, chưa triển khai | 2026-12-06 |
| ERD (tổ chức, người dùng & quyền, nền tảng; §18 app khách S10) | [erd.md](erd.md) | nháp (S10: thiết kế; Q-78…Q-83 chưa xác nhận) | 2026-12-05 |
| Ma trận phân quyền (+ §4–§6 quyền hiệu lực, 403/404, chống leo thang; §7.12/§8 app khách S10) | [permissions.md](permissions.md) | nháp (§4–§6 chờ duyệt; S10: Q-82 chưa xác nhận) | 2026-12-05 |
| User story: [TEN](user-stories/TEN-tenant-auth-rbac.md), [AUD](user-stories/AUD-audit-log.md), [ADM](user-stories/ADM-super-admin.md), [CH](user-stories/CH-zalo-channel.md), [INB](user-stories/INB-inbox.md) | user-stories/ | chờ duyệt (S1; S2: CH, INB, US-ADM-07) | 2026-11-02 |
| User story KH: app khách (US-KH-01…20) | [user-stories/KH-customer-app.md](user-stories/KH-customer-app.md) | nháp; phạm vi theo D1–D12 đã duyệt | 2026-12-05 |
| Wireframe: [đăng nhập](wireframes/login.md), [nhân viên](wireframes/staff.md), [role](wireframes/role-editor.md), [Super Admin](wireframes/admin-tenants.md) | wireframes/ | chờ duyệt (S1) | 2026-10-23 |
| Chuẩn hình ảnh: demo đã duyệt + đối chiếu với `apps/web`, [khung app](wireframes/app-shell.md) | [../design/README.md](../design/README.md), [reports/ui-demo-gap.md](reports/ui-demo-gap.md) | chờ duyệt (Q-29…Q-35) | 2026-11-08 |
| Mẫu app khách + kiểm kê màn P1/P2 | [kiểm kê](../design/customer-app/README.md), [mockup.html](../design/customer-app/mockup.html) | chuẩn hình ảnh; mẫu tĩnh, dữ liệu giả, thiết kế S10 | 2026-12-05 |
| Wireframe app khách: màn khách và tích hợp nhân viên | [khách](wireframes/customer-app.md), [nhân viên](wireframes/customer-app-staff.md) | nháp thiết kế S10 | 2026-12-05 |
| Kế hoạch sprint | [sprint-plan.md](sprint-plan.md) | nháp; S10 chờ S8 đóng, sau đó song song S9 (D12) | 2026-12-06 |
| Task S0 | [tasks/S0.md](tasks/S0.md) | đã duyệt | 2026-10-19 |
| Task S1 | [tasks/S1.md](tasks/S1.md) | chờ duyệt | 2026-10-23 |
| Task S2 | [tasks/S2.md](tasks/S2.md) | chờ duyệt | 2026-11-02 |
| Task S10: App khách hàng | [tasks/S10.md](tasks/S10.md) | nháp; 24 task đều `todo`, chờ S8 đóng | 2026-12-06 |
| Definition of Done | [workflow/definition-of-done.md](workflow/definition-of-done.md) | đã duyệt | 2026-10-19 |
| Quy trình tự động (Claude + Codex) | [workflow/agent-workflow.md](workflow/agent-workflow.md) | đã duyệt | 2026-10-19 |
| Câu hỏi mở | [open-questions.md](open-questions.md) | Q-01…Q-83 + P-01…P-03 ở `permissions.md` §9; Q-35 đã chốt theo D7; Q-78…Q-83 còn Mở (mặc định, chưa xác nhận bởi chủ dự án) | 2026-12-05 |
