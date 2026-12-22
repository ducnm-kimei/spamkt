# Quyết định 23/12/2026: Dùng dịch vụ tại quầy, gói linh hoạt và hết hạn, số dư cấp, voucher, quy đổi và đổi trả

Nguồn: 5 yêu cầu của khách hàng của chủ dự án (phiên chat 23/12/2026) và các phản hồi cùng phiên. Mã **V1–V12** thắng mọi tóm tắt cũ khi mâu thuẫn; cụ thể **mở lại T3/T5** ([2026-12-16](2026-12-16-customer-orders-payments.md): "không tài khoản dư trả trước") ở đúng phần số dư không phải tiền thu. Phần còn lại của T1–T5, G1–G5, R1–R8 và quyết định hủy đơn hoàn tiền (20/12) giữ nguyên.

## Hiện trạng đã kiểm trên `origin/dev` (23/12/2026)

- **Số dư tiền thu đã có** (#2553, #2581, migration 0119): `creditAvailableVnd` = tiền thu ròng − phần đã gán vào đơn `active`, tính từ sổ `customer_payments`; kiểu phiếu `credit` (method `credit`) dùng số dư trả một đơn, không thu tiền lần hai, không đổi doanh thu theo ngày thu. Số dư này **chỉ sinh từ tiền thật** khách trả dư hoặc trả chung.
- **Dùng gói không hẹn:** chỉ có `manual_use` (lý do, không KTV/phòng/lịch sử, không phát `appointment.completed`).
- **Gói:** `customer_packages.expires_on` chỉ là cờ `expired` đọc ra; không có bút toán hết hạn, không có job. Dòng gói 1–5 dòng, 1–100 buổi (G5); gói tuỳ chọn khi bán đã làm được qua `title` + dòng snapshot nhưng chưa có lựa chọn "Gói tuỳ chọn" thống nhất.
- **Chưa có:** voucher, số dư không phải tiền thu, hạn số dư, quy đổi buổi, trả hàng/dịch vụ.

## Quyết định

| Mã | Quyết định | Trạng thái |
| --- | --- | --- |
| V1 | **Không làm ví riêng.** Mở rộng `customer_payments`: thêm kiểu `grant` (cấp số dư **không phải tiền thu**) kèm nguồn `voucher \| session_conversion \| service_return \| product_return \| adjustment`, `expires_on` tuỳ chọn, lý do. Số dư vẫn tính từ sổ, không cột ghi tay (khuôn bất biến 9 của kho). | Chốt 23/12 |
| V2 | **Hai nguồn số dư tách bạch**: (a) *tiền khách trả dư* (công thức hiện có, không hết hạn, hoàn tiền được bằng đảo phiếu thu); (b) *số dư cấp* (`grant`: không bao giờ thành tiền mặt, có thể hết hạn). Giao diện hiện **một con số tổng**, bấm vào thấy hai dòng và chi tiết từng khoản cấp. | Chốt 23/12 |
| V3 | **Thứ tự tiêu: số dư cấp trước** (hạn gần nhất trước, không hạn sau cùng, cùng hạn thì cấp sớm trước), hết mới đến tiền trả dư. Mỗi dòng `credit` ghi rõ lấy từ khoản cấp nào (`grant_id`) hoặc từ tiền trả dư, để hủy đơn hoàn đúng nguồn (tiền hoàn về tiền, cấp hoàn về cấp, kể cả khoản đã hết hạn thì không hoàn lại số dư). | Chốt 23/12 |
| V4 | **Doanh thu giữ T4 (cash basis)**: chỉ tiền thu thật. `grant` không bao giờ vào doanh thu; báo cáo có thêm dòng riêng "Tiêu từ số dư cấp" và "Số dư cấp còn lại (nghĩa vụ phục vụ)". Công thức công nợ cập nhật: nợ = tổng đơn `active` − net thu − **phần đơn trả bằng số dư cấp**. | Chốt 23/12 |
| V5 | **Voucher** = dòng đơn loại `voucher` (giá bán snapshot, ví dụ 7.000.000) + khoản `grant` mệnh giá (10.000.000) tạo **khi đơn voucher được trả đủ** (idempotent, một khoản cấp mỗi dòng voucher). Tiền 7 triệu gán vào đơn voucher nên **không** thành tiền trả dư; số dư sau mua = 10 triệu, doanh thu = 7 triệu. Danh mục `vouchers` (tên, mệnh giá, giá bán, hạn dùng theo ngày kể từ lúc mua hoặc null, lưu trữ thay xóa). Quản trị: `booking.settings` `all` (khuôn catalog gói G3); bán: `customer.order` + `customer.payment`. | Chốt 23/12 (cách ghi), chi tiết Q-99 |
| V6 | **Hết hạn số dư cấp** bằng job hằng ngày (giờ VN): ghi một dòng `grant_close` (lý do `expired`) về phần còn lại của khoản cấp; idempotent (unique mỗi khoản cấp một dòng đóng). Voucher hủy khi **chưa tiêu đồng nào** → `grant_close` lý do `voided`; đã tiêu một phần thì không hủy được. | Mặc định, chờ xác nhận (Q-100, Q-104) |
| V7 | **Dùng dịch vụ tại quầy không cần hẹn**: tạo lịch hẹn nguồn `walk_in` bắt đầu ngay, **đi qua service chuyển trạng thái hiện có** (confirmed → checked_in → in_progress → completed trong cùng transaction, giữ `appointment_status_history`); không thêm cạnh vào máy trạng thái §8. Cho chọn **đích danh dòng gói để trừ**; trừ buổi ghi cùng transaction với khóa idempotent `auto` theo lịch nên handler `appointment.completed` thấy đã trừ thì bỏ qua (hợp đồng event v1 giữ nguyên 4 UUID, G4: 1 buổi = 1 dịch vụ). Vẫn kiểm KTV/phòng/giờ mở cửa theo luật khả dụng; trùng lịch chỉ khi chính sách `overlapPolicy` cho phép (Q-84). | Chốt 23/12 |
| V8 | **Gói tuỳ chọn** là lựa chọn dựng sẵn trong giao diện bán (không phải dòng catalog, không seed), có sẵn cho mọi spa cũ và mới ngay khi đăng ký; tên đặt mỗi lần bán (`customer_packages.title`), không vào catalog; mỗi dòng có giá riêng, giá tổng = cộng dòng − chiết khấu, snapshot sang dòng đơn; thêm dịch vụ lẻ và số buổi từng dòng tự do trong giới hạn: **tối đa 10 dòng, 1–100 buổi** (nâng từ 5 chỉ cho gói tuỳ chọn; gói catalog vẫn ≤ 5, G5). | Đã chốt 23/12/2026 (Q-98) |
| V9 | **Hai loại gói**: `sessions` (số buổi, hạn dùng tuỳ chọn) và `time` (bắt buộc có hạn, **không giới hạn số buổi** trong hạn; dòng gói `sessions_included` null). Hạn tính **từ ngày bán**; số ngày hiệu lực nhập lúc bán hoặc lấy từ catalog (`valid_days`). Hết hạn: job hằng ngày ghi lượt `expiry` về 0 cho từng dòng (append-only, unique mỗi dòng một lượt hết hạn, ghi cả số buổi bị hủy), đặt gói `expired`, phát `package.expired`; gói đã hết hạn không còn trừ buổi, không đảo được; buổi bị hủy do hết hạn **không** quy đổi số dư. | Đã chốt 23/12/2026 (Q-101) |
| V10 | **Quy đổi buổi sang số dư**: người có quyền mới `customer.refund` chọn dòng gói, số buổi còn lại muốn đổi, **số tiền mỗi buổi do spa nhập** (mặc định gợi ý = giá gói / tổng buổi; không đặt trần, bắt lý do, ghi audit). Cùng transaction: lượt `conversion` trừ buổi + khoản `grant` nguồn `session_conversion` (không hạn). Hoàn tác chỉ khi khoản cấp chưa tiêu. Gói đã dùng một phần hay chưa dùng đều đổi được phần buổi còn lại. | Mặc định, chờ xác nhận (Q-102) |
| V11 | **Đổi trả hàng/dịch vụ lẻ**: trả dòng đơn `product` hoặc `service` (số lượng ≤ đã mua − đã trả), spa nhập giá trị đổi, chọn **nhập kho lại** (về lô gốc, giữ giá vốn lô; phiếu `sale_return`) hoặc **hủy hàng** (`disposal`); sinh `grant` nguồn `product_return`/`service_return`. Không đảo doanh thu tiền thu (không có tiền chuyển), báo cáo lãi gộp trừ giá vốn hàng đã nhập lại. Sổ trả append-only (`customer_order_returns`). | Mặc định, chờ xác nhận (Q-103) |
| V12 | **Quyền**: mới `customer.refund` (quy đổi, đổi trả, cấp điều chỉnh, hủy voucher), phạm vi `all`/`branch`, mặc định Chủ sở hữu + Quản lý, tắt cho Sale/KTV/Bác sỹ (bất biến 3, quyền nhạy cảm). Số dư cấp **không hoàn tiền mặt** (Q-104). Mọi thao tác ghi audit cùng transaction (bất biến 8). Bất biến mới thay T3/T5 ghi vào `CLAUDE.md` bằng PR R3 riêng (S32-01). | Chốt 23/12 (quyền); Q-104 |

## Hệ quả thiết kế chính

- Không bảng ví mới. `customer_payments` thêm kiểu `grant`, `grant_close` và cột `grant_source`, `expires_on`, `grant_id` (trên `credit` và `grant_close`), `order_item_id` (voucher); mọi CHECK hình dạng nới trong cùng một migration như 0119; doanh thu chỉ cộng `payment`/`reversal`.
- `creditAvailableVnd` tách thành `cashCreditVnd` + `grantCreditVnd`; API và hộp thoại thanh toán trả cả hai và tự gán theo V3.
- Mọi ghi vào sổ (cấp, tiêu, đóng) đi qua một service duy nhất, khoá theo khách như `lockCustomerBilling`.
- Thứ tự sprint: S30 (tại quầy) và S31 (gói) và S32 (số dư + voucher) không phụ thuộc nhau; S33 chờ S31 + S32 (cần `grant` và lượt `conversion`). Migration tuần tự. Tối đa 3 luồng song song.

## Câu hỏi mở để chủ dự án xác nhận

Q-98…Q-105 trong `open-questions.md`; mỗi câu có mặc định an toàn, task chạy theo mặc định nếu chưa trả lời và ghi `OWNER-REPORT.md`.
