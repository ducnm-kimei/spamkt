# Quyết định 16/12/2026: Đơn dịch vụ, thu chi và sổ công nợ của khách

Chủ dự án chốt trong phiên chat 16/12/2026. Mã **T1–T5** thắng mọi tóm tắt cũ về doanh thu/thu chi khi mâu thuẫn; cụ thể **mở lại Q-29 (a)/Q-30 (a) ở đúng phần doanh thu** (thay ước tính bằng tiền thu thật), phần còn lại của hai quyết định đó giữ nguyên (không ước tính theo giá lịch, không báo cáo kho). G1–G5 (gói liệu trình, cùng ngày) giữ nguyên; việc bán gói là một dòng đơn loại `package`.

| Mã | Quyết định |
| --- | --- |
| T1 | **Phạm vi**: đơn dịch vụ của khách gồm **dịch vụ lẻ + gói liệu trình**; giá dòng là **snapshot lúc bán** (đề xuất từ `services.price_vnd` / giá gói, nhân viên chỉnh được trước khi lưu). **Bán sản phẩm tại quầy không đợt này** (hook `sale_issue` của kho giữ nguyên, quyết định 66); **không thanh toán online/gateway** (giữ brief §1). |
| T2 | **Sổ thu append-only**: nhân viên ghi thu tại quầy (`customer_payments`: tiền mặt/chuyển khoản/thẻ, `branch_id` nơi thu); đảo thu đúng một lần, bắt buộc lý do; thu gắn đơn hoặc trả chung trừ nợ. Đơn **bất biến sau khi tạo** — hủy có lý do, giữ dòng cho lịch sử. |
| T3 | **Công nợ = tổng đơn `active` − net thu** (thu − đảo, kể cả trả chung), **không cột tay** — đúng khuôn bất biến 9 của kho (sổ cái append-only). Thu thừa hiển thị "khách dư" (nợ âm cho phép); **không tài khoản dư trả trước** (T trả chung, không credit balance). Khi S19 triển khai, thêm bất biến này vào `CLAUDE.md` (PR riêng R3). **Ghi chú 23/12/2026:** phần "không tài khoản dư trả trước" bị [V1](2026-12-23-balance-voucher-walkin.md) thay thế; bất biến mới ở `CLAUDE.md` mục 11. |
| T4 | **Doanh thu báo cáo theo ngày thu (cash basis)**: doanh thu kỳ = sổ thu − đảo theo `created_at` (giờ VN), báo cáo theo cơ sở thu/nhân viên thu; công nợ cuối kỳ theo khách. Mở lại phần doanh thu của Q-29/Q-30: thẻ "Doanh thu thu hôm nay" (Tổng quan, vị trí "Doanh thu dự kiến" của demo, đổi nhãn) + khối "Doanh thu" và "Công nợ cuối kỳ" trong trang Báo cáo. |
| T5 | **Quyền mới** `customer.order` (tạo/hủy đơn) và `customer.payment` (thu/đảo), phạm vi `assigned`/`branch`/`all`; Chủ sở hữu `all`, Quản lý `all` (A12), Sale `assigned`, Bác sỹ/KTV tắt. Thêm vào danh mục + template + migration grant ở **S19-01** (R3, khuôn 0085/0093); xem đơn/thu/nợ trong hồ sơ theo `customer.view`; báo cáo theo `report.view` phủ cơ sở. **Ghi chú 23/12/2026:** xem ghi chú ở T3; [V12](2026-12-23-balance-voucher-walkin.md) thêm quyền `customer.refund` (chưa triển khai). |

## Hệ quả thiết kế chính

- 3 bảng mới (erd.md §20, quyết định 91–94): `customer_orders` (đầu đơn, hủy có lý do), `customer_order_items` (**bất biến**, mỗi dòng 1 đơn vị, `kind service|package`), `customer_payments` (append-only, `kind payment|reversal`, unique đảo một lần).
- Tổng tiền đơn = SUM dòng; nợ khách = SUM đơn active − net thu; doanh thu kỳ = thu − đảo; cả ba đều **tính từ sổ**, không cột ghi tay.
- Bán gói (S13-01) tạo đơn dòng `package` trỏ `customer_packages` trong cùng luồng (S20-03, chạy sau S13-01/02).
- App khách: sau cờ `customer_app_phase2` tab Đơn hàng có dữ liệu thật (`GET me/orders`, `GET me/payments`, S20-04).
- Sprint: **S19** (migration + quyền + API + báo cáo) chạy song song với S11–S14 theo U16 (migration serialize); **S20** (UI CRM, báo cáo, gắn gói, app khách).
- Đã cập nhật theo quyết định này: `erd.md` §20 + quyết định 91–94 + hàng US-KH-19, `permissions.md` §7.14, `user-stories/CUS-customer.md` (US-CUS-18…20, mới), `user-stories/KH-customer-app.md` (US-KH-19), `wireframes/customer-profile.md` (tab Đơn & thu), `wireframes/dashboard.md` (thẻ + khối doanh thu), `tasks/S19.md` + `tasks/S20.md` (mới), `sprint-plan.md` (hàng S19/S20), `open-questions.md` (Q-29/Q-30 cập nhật).
