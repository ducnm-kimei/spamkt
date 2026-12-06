# KH — App khách hàng (PWA `/khach/`)

Brief: §1 (app khách hàng, Phase 2 native), §4, §5, §6, §7, §8, §10, §13 · **Quyết định phạm vi: [`decisions/2026-12-05-customer-app.md`](../decisions/2026-12-05-customer-app.md) D1–D12** (chủ dự án 05/12/2026, chuẩn, không hỏi lại; thay brief §1 ở điểm "app khách hàng chỉ ở Phase 2" cho phần PWA) · Sprint: S10 (US-KH-01…20) · Mẫu: [`docs/design/customer-app/`](../../design/customer-app/README.md) · Kiến trúc: [ADR 0002](../adr/0002-customer-app.md) · ERD: `erd.md` mục 18 · Wireframe: [`customer-app.md`](../wireframes/customer-app.md), [`customer-app-staff.md`](../wireframes/customer-app-staff.md) · Trạng thái: nháp · Cập nhật: 2026-12-05

Quy ước chung:
- App ở `https://<spa>.spa-co.shop/khach/` (dev `http://<tenant>.spa.localhost/khach/`). **Tenant chỉ theo Host đã kiểm**; mọi tham số spa/tenant từ client bị bỏ qua (D8).
- App chạy khi gói có tính năng `customer_app` **và** tenant bật trong Cài đặt › App khách hàng. Gói của spa thật mặc định không có (D12). Không chạy được thì mọi API `/api/portal/*` trả 404 `PORTAL_UNAVAILABLE`, `/khach/` hiện "App chưa mở".
- **Khách chỉ thấy dữ liệu của chính mình.** RLS cách ly tenant; mọi API riêng tư lọc thêm theo `customer_id` của phiên, không nhận `customerId` từ client. Khách B gọi id của khách A cùng tenant → 404; id của tenant khác → 404 (cùng thân lỗi).
- Phiên khách tách hoàn toàn khỏi phiên nhân viên (cookie, guard, bảng). JWT nhân viên gọi API portal riêng tư → 401; cookie khách gọi API nhân viên → 401.
- Mọi ghi của khách và của nhân viên trong phạm vi này: audit cùng transaction (bất biến 8), actor `customer` hoặc `user`; audit/log không chứa SĐT, token, nội dung tin, dữ liệu da.
- Không có: thanh toán, OTP SMS, AI trả lời, tự đăng ký khách mới, app native, campaign qua push (D-"Không làm").
- Test không gọi Zalo thật (`FakeChannel`/SDK giả, bất biến 10).
- Câu hỏi còn mở có mặc định: Q-78…Q-83 (`open-questions.md`). Task làm theo mặc định, ghi "mặc định, chưa xác nhận bởi chủ dự án" trong PR và `OWNER-REPORT.md`.

## US-KH-01: Bật app khách theo gói và trong Cài đặt

**Là** Chủ sở hữu, **tôi muốn** bật/tắt app khách của spa, **để** chỉ mở cho khách khi đã chuẩn bị xong nội dung.

**Tiêu chí nghiệm thu**
- [ ] Given gói không có `customer_app` When mở Cài đặt › App khách hàng Then mục không hiện; gọi API cài đặt → 403 `PORTAL_DISABLED`; gọi `/api/portal/*` → 404 `PORTAL_UNAVAILABLE`.
- [ ] Given gói có `customer_app`, tenant chưa bật When khách mở `/khach/` Then trang "App chưa mở" (không tên khách, không danh sách); bật xong thì mở được ngay (không cache trạng thái tắt quá 60 giây).
- [ ] Tắt app: phiên khách còn hạn không dùng được (404) nhưng không bị xóa; bật lại thì dùng tiếp. Tin nhắn đã gửi giữ trong hộp chat.
- [ ] Tenant tạm ngưng (Q-19 (a)) → như app tắt; kích hoạt lại không làm sống phiên khách tạo trước mốc cắt.
- [ ] Bật/tắt cần `portal.settings` phạm vi `all`; Quản lý `branch` → 403. Audit `portal.settings_changed` (chỉ tên trường đổi).
- [ ] Gói mặc định và "Dùng thử" không có `customer_app`; seed dev có `customer_app` và `customer_app_phase2`.

**Ưu tiên:** Must · **Ước lượng:** S

## US-KH-02: Thương hiệu và công bố cơ sở/dịch vụ

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** đặt logo, màu, ảnh bìa, giới thiệu và chọn cơ sở/dịch vụ công khai, **để** app mang thương hiệu spa và chỉ hiện những gì spa muốn (D2, D10).

**Tiêu chí nghiệm thu**
- [ ] Trường toàn tenant: tên hiển thị (1–80), logo (PNG/JPEG/WebP ≤ 2 MB, vuông ≥ 512 px), ảnh bìa (≤ 3 MB), màu chủ đạo (hex), giới thiệu (≤ 1.000), hiện giá tham khảo (mặc định tắt), số giờ tối thiểu để khách tự hủy (0–168, mặc định 24), lời nhắc trước buổi (≤ 300). Cần `portal.settings` `all`.
- [ ] Màu không đạt tương phản AA với chữ trắng → server trả màu đã làm tối kèm cảnh báo; giao diện hiện xem trước.
- [ ] Công bố dịch vụ (toàn tenant, cần `all`): bật/tắt, mô tả công khai (≤ 1.000; khi bật lần đầu điền sẵn từ mô tả dịch vụ để nhân viên sửa), thứ tự. Dịch vụ lưu trữ tự mất khỏi phần công khai.
- [ ] Công bố cơ sở (cần `portal.settings` phủ cơ sở): bật/tắt, SĐT công khai (mặc định trống; nút "Dùng SĐT cơ sở"), link Zalo công khai (`https://zalo.me/…` hợp lệ), thứ tự. Quản lý cơ sở A sửa cơ sở B → 404.
- [ ] Sale/KTV/Bác sỹ không thấy mục; gọi API → 403.
- [ ] Sửa dùng `version` (409 `VERSION_CONFLICT`); audit mỗi lần lưu (không ghi nội dung giới thiệu, SĐT).
- [ ] Ảnh lưu ở `tenants/<tenant_id>/portal/…`; tải lên sai loại/kích thước → 422; tenant B không đọc được ảnh tenant A qua key đoán.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-03: Xem spa khi chưa đăng nhập

**Là** khách, **tôi muốn** mở link spa và thấy ngay cơ sở, dịch vụ, giá tham khảo, nút gọi/Zalo, **để** tìm hiểu trước khi đặt lịch (D2).

**Tiêu chí nghiệm thu**
- [ ] `/khach/` không cần đăng nhập: logo, ảnh bìa, giới thiệu, danh sách cơ sở công bố, nhóm dịch vụ công bố; một cơ sở thì không bắt chọn cơ sở.
- [ ] Chi tiết cơ sở: địa chỉ, giờ mở cửa (`branch_opening_hours`), ngày nghỉ sắp tới, SĐT công khai (nút Gọi `tel:`), link Zalo công khai, dịch vụ có ở cơ sở (`branch_services.enabled`).
- [ ] Chi tiết dịch vụ: tên, nhóm, mô tả công khai, thời lượng, giá "tham khảo" (chỉ khi spa bật và dịch vụ có giá), cơ sở có dịch vụ, nút "Đặt lịch".
- [ ] Không công bố hoặc lưu trữ → 404 dù biết id; dịch vụ công bố nhưng tắt ở cơ sở → không hiện ở cơ sở đó.
- [ ] DTO chỉ có trường cho phép (test hợp đồng): không mô tả nội bộ, không SĐT cơ sở chưa chép sang SĐT công khai, không nhân viên, không phòng/giường, không id tenant.
- [ ] Deep link `/khach/co-so/<id>`, `/khach/dich-vu/<id>` mở trực tiếp và tải lại được; host tenant B với id của tenant A → 404.
- [ ] Giới hạn tốc độ theo IP (vượt → 429); trang đầu hiện < 2 giây trên 4G giả lập (Lighthouse mobile, ghi số đo).

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-04: Cài app lên màn hình chính

**Là** khách, **tôi muốn** được mời thêm app vào màn hình chính nhưng vẫn dùng bình thường trên trình duyệt, **để** mở nhanh lần sau.

**Tiêu chí nghiệm thu**
- [ ] Manifest theo tenant: tên spa, màu chủ đạo, icon từ logo (hoặc icon mặc định), `start_url`/`scope`/`id` = `/khach/`; không token, không dữ liệu cá nhân.
- [ ] Lời mời chỉ hiện sau khi nội dung đầu đã hiện; Chromium: bấm "Cài" mới gọi `prompt()`; iPhone Safari: hướng dẫn Chia sẻ › Thêm vào MH chính; trình duyệt trong Zalo/Facebook: hướng dẫn mở trình duyệt ngoài + nút sao chép link.
- [ ] Bỏ qua → ẩn 7 ngày (`khach:install-dismissed`); chế độ standalone không hiện.
- [ ] SW khách phạm vi `/khach/` và SW nhân viên phạm vi `/` cùng tồn tại: mở app nhân viên rồi app khách và ngược lại, mỗi trang do đúng SW điều khiển; SW nhân viên không xử lý request `/khach*`; không cache nào xóa cache của bên kia.
- [ ] Offline: vỏ app hiện, màn nói rõ cần mạng; không hiện dữ liệu cá nhân từ cache.

**Ưu tiên:** Should · **Ước lượng:** M

## US-KH-05: Đăng nhập bằng link qua Zalo

**Là** khách đã nhắn Zalo với spa, **tôi muốn** nhập SĐT và nhận link đăng nhập qua Zalo, **để** vào app không cần mật khẩu (D3).

**Tiêu chí nghiệm thu**
- [ ] Given SĐT khớp một khách (chưa gộp) có hội thoại 1–1 trên tài khoản Zalo cá nhân đang hoạt động gắn Zalo ID của khách When gửi SĐT Then một tin hệ thống chứa link `…/khach/dang-nhap#t=<token>` vào hàng đợi gửi của tài khoản đó, ưu tiên thấp hơn chat tay (bất biến 6); test với `FakeChannel` thấy đúng một job.
- [ ] Mọi trường hợp (khớp, SĐT lạ, khách không có Zalo, SĐT sai định dạng hợp lệ về cú pháp, vượt giới hạn) trả cùng `202` và cùng thân; chênh thời gian phản hồi p95 giữa khớp và không khớp < 50 ms (việc gửi chạy ở job). SĐT sai cú pháp → 422 (không phụ thuộc CRM).
- [ ] SĐT lạ không tạo khách, không tạo hội thoại (D4).
- [ ] Giới hạn: theo SĐT 3/15 phút và 6/ngày, theo IP 10/15 phút, theo tenant 200/giờ; vượt thì không gửi (vẫn `202`); số đếm không ghi SĐT rõ.
- [ ] Link dùng một lần, hạn 15 phút. Mở link (GET) **không** tiêu link; bấm "Đăng nhập" mới đổi lấy phiên. Link hết hạn/đã dùng/sai/khác tenant → cùng lỗi `LOGIN_LINK_INVALID` và màn "Link đã hết hạn" + nút gửi lại.
- [ ] Đổi thành công: cookie `spa_portal` (`HttpOnly`, `Secure` ở production, `SameSite=Lax`, `Path=/api/portal`), phiên hạn tuyệt đối 90 ngày; audit `portal.login` actor `customer`.
- [ ] Token không xuất hiện trong log API/Caddy (fragment), không trong audit, không trong `Referer`.
- [ ] Màn sau khi gửi: "Nếu số này đã nhắn Zalo với spa, link sẽ tới Zalo của bạn trong ít phút. Không nhận được? Liên hệ spa" + nút Gọi/Zalo của cơ sở (D4).

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-06: Nhân viên gửi link app cho khách

**Là** Lễ tân/Sale có quyền, **tôi muốn** bấm "Gửi link app" trong hồ sơ khách, **để** khách không tự nhận được link (chưa có Zalo, SĐT khác) vẫn vào được app (D4).

**Tiêu chí nghiệm thu**
- [ ] Nút trong hồ sơ khách khi gói có `customer_app`, tenant bật, người dùng có `customer.portal_invite` phủ khách. Thiếu quyền → nút ẩn, API 403; khách ngoài phạm vi → 404.
- [ ] Lựa chọn "Gửi qua Zalo" chỉ bật khi khách có hội thoại Zalo phù hợp; đi qua hàng đợi gửi như US-KH-05.
- [ ] "Sao chép link" / "Hiện QR": link dùng một lần, hạn 15 phút, hiện một lần (không lưu, không xem lại); tạo link mới vô hiệu link chưa dùng trước đó của cùng khách.
- [ ] "Đăng xuất app khách": thu hồi mọi phiên của khách; phiên bị thu hồi gọi API → 401 ngay.
- [ ] Hồ sơ hiện "Đã dùng app" + lần đăng nhập gần nhất (không thiết bị/IP).
- [ ] Audit `portal.link_issued` (kênh), `portal.sessions_revoked`; không ghi token.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-07: Phiên khách, đăng xuất, thu hồi

**Là** khách, **tôi muốn** giữ đăng nhập lâu và tự đăng xuất được, **để** tiện mà vẫn an toàn.

**Tiêu chí nghiệm thu**
- [ ] Phiên hạn tuyệt đối 90 ngày; quá hạn → 401, app về màn đăng nhập, giữ bản nháp đặt lịch.
- [ ] Đăng xuất: thu hồi phiên hiện tại, xóa cookie, hủy đăng ký push của phiên.
- [ ] Gộp khách (S3-11): phiên của hồ sơ bị gộp vào hồ sơ khác bị thu hồi; khách đăng nhập lại vào hồ sơ còn lại.
- [ ] Thu hồi vĩnh viễn (không bỏ thu hồi được, trigger DB).
- [ ] JWT nhân viên dùng cho `/api/portal/me` → 401; cookie `spa_portal` dùng cho `/api/customers` → 401.
- [ ] Phiên tenant A dùng trên host tenant B → 401 (tra digest trong `withTenant` của host).

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-08: Trang chủ của khách đã đăng nhập

**Là** khách, **tôi muốn** thấy tên mình, lối tắt, lịch hẹn sắp tới và liệu trình đang dùng, **để** nắm nhanh việc của mình ở spa.

**Tiêu chí nghiệm thu**
- [ ] Hero: chữ lồng + tên hiển thị (không SĐT); hàng số điểm/lượt/tiết kiệm và nhãn hạng **ẩn** khi cờ `customer_app_phase2` tắt (D11).
- [ ] Lối tắt: Liệu trình, Lịch hẹn (cờ tắt) / Đơn hàng (cờ bật), Nhắn spa, Đặt lịch.
- [ ] "Lịch hẹn sắp tới": lịch gần nhất Chờ duyệt/Đề xuất giờ khác/Đã xác nhận của chính khách; không có → trạng thái trống + "Đặt lịch".
- [ ] "Liệu trình của tôi": tối đa 2 gói đang dùng + "Xem tất cả".
- [ ] Ưu đãi đổi điểm chỉ khi cờ Phase 2 bật.
- [ ] Không có dữ liệu da trên trang chủ.

**Ưu tiên:** Must · **Ước lượng:** S

## US-KH-09: Nhân viên quản lý gói liệu trình trong hồ sơ khách

**Là** Sale/Quản lý, **tôi muốn** tạo gói liệu trình cho khách (dịch vụ, số buổi, hạn dùng, giá tham khảo), **để** theo dõi số buổi còn lại mà không cần hệ thống thu tiền (D7, trả lời Q-35).

**Tiêu chí nghiệm thu**
- [ ] Tạo: dịch vụ đang hoạt động, số buổi 1–100, hạn dùng (tùy chọn, ≥ hôm nay giờ VN), cơ sở (một cơ sở hoặc mọi cơ sở), giá tham khảo (tùy chọn, chỉ hiển thị), ghi chú nội bộ (≤ 500, không hiện cho khách). Cần `customer.package` phủ khách.
- [ ] Sửa hạn dùng, giá tham khảo, ghi chú (dùng `version`); không sửa dịch vụ/số buổi khi đã có lượt dùng (409 `PACKAGE_IN_USE`); hủy gói có lý do (trạng thái `cancelled`, giữ lịch sử).
- [ ] Chỉnh tay: "Trừ 1 buổi" (lý do bắt buộc) và "Hoàn 1 buổi" (đảo đúng một lượt, lý do bắt buộc); không hoàn quá số đã dùng; ghi lượt append-only, không sửa/xóa lượt.
- [ ] Không có trường số tiền đã trả, công nợ, thanh toán.
- [ ] Hồ sơ khách: tab/mục "Liệu trình" (đang dùng, đã xong, hết hạn, đã hủy), tiến độ x/y, lịch sử lượt (lịch hẹn, ngày, tự động/tay, người). Xem cần `customer.view` phủ khách.
- [ ] Ngoài phạm vi → 404; thiếu quyền → 403; tenant khác → 404. Audit `customer.package_created|updated|cancelled|adjusted`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-10: Tự trừ buổi khi lịch hoàn thành

**Là** Quản lý, **tôi muốn** mỗi lịch hẹn hoàn thành của dịch vụ trong gói tự trừ 1 buổi, **để** không phải trừ tay (D7).

**Tiêu chí nghiệm thu**
- [ ] Given khách có gói `active` còn buổi, còn hạn, cùng dịch vụ (và cùng cơ sở nếu gói gắn cơ sở) When lịch chuyển Hoàn thành Then một lượt tự trừ gắn `appointment_id`; gói hết buổi → `completed`.
- [ ] Nhiều gói phù hợp → gói hạn gần nhất trước (không hạn sau cùng), rồi gói tạo trước.
- [ ] Sự kiện `appointment.completed` tới hai lần → một lượt (unique `(tenant_id, appointment_id)`).
- [ ] Không gói phù hợp → không làm gì, không lỗi. Gói hết hạn → không trừ.
- [ ] Handler ghép vào chỗ ghép `appointment.completed` hiện có (campaign, kho): lỗi gói không làm hỏng campaign/kho và ngược lại; payload sự kiện không đổi; test campaign và kho giữ nguyên kỳ vọng.
- [ ] Worker tắt lúc phát sự kiện → đối soát 48 giờ theo tenant trừ bù (chỉ lịch hoàn thành sau mốc triển khai, không trừ bù lịch cũ).
- [ ] Lịch không đổi `version`; chạy trong `withTenant`; tenant khác không bị chạm.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-11: Nhắc gia hạn gói

**Là** Sale, **tôi muốn** thấy khách sắp hết buổi hoặc sắp hết hạn gói, **để** tư vấn gia hạn (D7).

**Tiêu chí nghiệm thu**
- [ ] Gói `active` còn ≤ 1 buổi hoặc hết hạn trong ≤ 14 ngày (Q-83) → nhãn "Sắp hết" trong hồ sơ khách và danh sách gói; app khách hiện "Còn 1 buổi — liên hệ spa để gia hạn".
- [ ] Không tự gửi tin Zalo hay push quảng cáo (D9).
- [ ] Hết hạn còn buổi → trạng thái hiển thị "Hết hạn" (tính theo ngày giờ VN), không trừ tiếp.

**Ưu tiên:** Should · **Ước lượng:** S

## US-KH-12: Khách xem liệu trình và tiến độ

**Là** khách, **tôi muốn** xem các gói liệu trình, số buổi đã làm/còn lại, buổi tiếp theo, **để** theo dõi quá trình điều trị.

**Tiêu chí nghiệm thu**
- [ ] Tab Liệu trình: thẻ tổng (gói đang có, buổi đã làm, buổi còn lại); thẻ từng gói (dịch vụ, nhóm, nhãn Đang dùng/Xong/Hết hạn/Sắp hết, tiến độ, buổi tới).
- [ ] Chi tiết gói: dòng thời gian buổi đã làm (ngày, tên dịch vụ của lịch), buổi sắp tới (lịch đã đặt cùng dịch vụ, giờ, cơ sở, lời nhắc chung của spa), buổi chưa làm "Buổi N".
- [ ] Gói đã hủy không hiện; giá tham khảo và ghi chú nội bộ của gói không hiện ở tab này.
- [ ] Phần không phải dữ liệu da (tiến độ, ngày) hiện **không cần** đồng ý dữ liệu da.
- [ ] Gói của khách khác cùng tenant (id đoán) → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-13: Khách xem dữ liệu da của chính mình

**Là** khách, **tôi muốn** xem ảnh trước/sau, điểm sức khỏe da, mức sắc tố và ghi chú của buổi đã làm, **để** thấy kết quả điều trị (D6).

**Tiêu chí nghiệm thu**
- [ ] Lần đầu mở phần dữ liệu da → màn đồng ý (nội dung theo phiên bản văn bản của tenant); bấm đồng ý ghi `consents` loại `portal_clinical_view`, `method = 'customer_app'`, actor `customer`, cùng transaction với audit.
- [ ] Thiếu đồng ý `portal_clinical_view` hoặc đồng ý lưu `clinical_data` không `granted` → API 403 `CONSENT_REQUIRED`, app hiện ô khóa; không trả URL ảnh.
- [ ] Có đồng ý: ảnh trước/sau, chỉ số buổi, ghi chú buổi có `visibility = 'customer'`, hồ sơ da (tình trạng da, dị ứng, chống chỉ định). Ghi chú/ảnh `internal` **không bao giờ** trả (test hợp đồng + test quét phản hồi).
- [ ] Mỗi lần gọi API chi tiết dữ liệu da: audit `customer.clinical_viewed` actor `customer`, `actor_id = customer_id`, cùng transaction; lỗi audit → không trả dữ liệu.
- [ ] URL ảnh ký ≤ 300 giây; phản hồi `Cache-Control: no-store`; SW không cache ảnh hay API; trình xem ảnh không tải ảnh khi chưa đồng ý.
- [ ] Rút đồng ý trong Tài khoản → lần gọi sau 403; audit `customer.consent_withdrawn`.
- [ ] Không log nội dung, không đưa dữ liệu da vào push hay trang chủ.

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-14: Nhân viên ghi chỉ số buổi và đánh dấu nội bộ

**Là** KTV/Bác sỹ có quyền ghi dữ liệu da, **tôi muốn** nhập điểm sức khỏe da, mức sắc tố cho buổi và chọn ghi chú/ảnh nào chỉ nội bộ, **để** khách thấy đúng thứ nên thấy (D6).

**Tiêu chí nghiệm thu**
- [ ] Chỉ số buổi gắn lịch hẹn của khách: điểm 0–100 (số nguyên), mức sắc tố `low|medium|high`; lưu mã hóa; cần `customer.clinical.note` phủ khách; audit.
- [ ] Ghi chú buổi và ảnh có công tắc "Chỉ nội bộ"; mặc định theo Q-78 (ghi chú buổi và ảnh mới: hiện cho khách; ghi chú bác sỹ mới: nội bộ; dữ liệu có trước S10: nội bộ).
- [ ] Ảnh mới chọn được lịch hẹn (buổi) để gắn vào dòng thời gian của khách.
- [ ] Đổi hiển thị ghi audit (`customer.clinical_visibility_changed`); thiếu quyền → 403; ngoài phạm vi → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-15: Khách xem và quản lý lịch hẹn

**Là** khách, **tôi muốn** xem lịch sắp tới và lịch sử, tự hủy khi còn kịp, **để** chủ động lịch của mình (D11).

**Tiêu chí nghiệm thu**
- [ ] Tab Lịch hẹn (cờ Phase 2 tắt): Sắp tới (Chờ duyệt, Đề xuất giờ khác, Đã xác nhận) và Lịch sử (Hoàn thành, Đã hủy, Từ chối, Vắng mặt), phân trang cursor; mỗi lịch: dịch vụ, cơ sở, giờ (giờ VN), trạng thái. Không ghi chú nội bộ, không tên KTV (trừ khi spa bật sau này), không lịch của khách khác.
- [ ] Đề xuất giờ khác: khách chấp nhận giờ đề xuất trong app (cùng luật với link token hiện có) hoặc nhắn spa.
- [ ] Tự hủy: chỉ lịch Đã xác nhận/Đề xuất giờ khác còn ≥ `cancel_min_hours` trước giờ hẹn; lý do tùy chọn; ghi lịch sử trạng thái actor `customer`; báo nhân viên như khách hủy qua link. Quá hạn hoặc lịch Chờ duyệt → nút "Nhắn spa để hủy/đổi" (Q-81).
- [ ] Không có cạnh mới trong máy trạng thái (Q-37 (a)); hủy dùng `version` (409 khi lịch vừa đổi).
- [ ] Lịch của khách khác → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-16: Đặt lịch trong app

**Là** khách, **tôi muốn** chọn dịch vụ, cơ sở, giờ khi chưa đăng nhập và chỉ đăng nhập khi bấm đặt, **để** đặt nhanh (D8).

**Tiêu chí nghiệm thu**
- [ ] Chưa đăng nhập: chọn cơ sở công bố → dịch vụ công bố có ở cơ sở → ngày → giờ trống (`/api/portal/public/slots`, không giữ chỗ). Bản nháp trong `sessionStorage` (`khach:draft`), không dữ liệu cá nhân.
- [ ] Bấm "Đặt lịch" → đăng nhập (US-KH-05) → quay lại bản nháp → server kiểm lại công bố + khả dụng → giữ chỗ 15 phút loại `portal` → khách xác nhận (ghi chú ≤ 500) → lịch Chờ duyệt, nguồn `customer_app`, vào luồng duyệt hiện có, push nhân viên theo quyền.
- [ ] Giờ vừa bị lấy → 409 `SLOT_TAKEN`, app hiện giờ khác; dịch vụ/cơ sở bị gỡ công bố → 404 và xóa nháp.
- [ ] Idempotency-Key: bấm hai lần → một lịch. Hai khách cùng giờ cuối → một người thắng (Postgres thật).
- [ ] Tối đa 3 lịch Chờ duyệt mở từ app mỗi khách → 409 `TOO_MANY_PENDING`.
- [ ] Link token cũ `/dat-lich/<token>` chạy như cũ (test hồi quy). Không có đường đặt lịch không đăng nhập (Q-38 vẫn đóng).

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-17: Chat với spa qua app

**Là** khách, **tôi muốn** nhắn spa ngay trong app và nhận trả lời của nhân viên, **để** không phải chuyển sang Zalo (D5).

**Tiêu chí nghiệm thu**
- [ ] Gửi chữ (1–2.000 ký tự) với khóa idempotency; tin hiện ngay (lạc quan), ✓ khi server lưu; gửi lại cùng khóa → một tin.
- [ ] Tin vào hộp chat hiện có như kênh **App** (huy hiệu kênh), cùng quy tắc chia khách/hàng chờ/chỉ định/SLA/realtime/push nhân viên theo quyền xem hội thoại (bất biến 2). Hội thoại gắn `customer_id` của phiên và cơ sở theo Q-79.
- [ ] Nhân viên trả lời bằng ô soạn hiện có (gồm trả lời nhanh mẫu); tin đi qua hàng đợi `send-<tài khoản app>` (bất biến 6); app khách thấy tin trong ≤ 5 giây khi màn chat mở (Q-80), push khi đóng.
- [ ] Chip gợi ý của khách là câu cố định gửi như tin thường; không AI, không trả lời tự động.
- [ ] Huy hiệu số tin chưa đọc trên tab Tin nhắn; mở màn chat đánh dấu đã đọc (phía khách).
- [ ] Khách chỉ đọc hội thoại app của chính mình; không thấy ghi chú nội bộ, @mention, tin Zalo, tin hệ thống, tên nhân viên ngoài tên cơ sở.
- [ ] Campaign không chọn được hội thoại kênh App làm người nhận.
- [ ] Giới hạn tốc độ: 20 tin/phút mỗi phiên (vượt → 429).

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-18: Thông báo đẩy cho khách

**Là** khách, **tôi muốn** nhận thông báo khi lịch được duyệt/đổi/hủy, trước giờ hẹn và khi spa trả lời, **để** không bỏ lỡ (D9).

**Tiêu chí nghiệm thu**
- [ ] Xin quyền thông báo chỉ khi khách bấm "Bật thông báo" (Tài khoản hoặc sau khi đặt lịch); không xin khi mở app.
- [ ] Đăng ký gắn phiên khách; phiên thu hồi/hết hạn → không gửi; đăng xuất → xóa đăng ký.
- [ ] Gửi khi: lịch Đã xác nhận, Đề xuất giờ khác, Từ chối, Đã hủy (bởi spa); nhắc trước giờ hẹn (theo mốc nhắc S5); spa trả lời tin app. Chỉ tới đúng khách (test: khách B cùng tenant không nhận).
- [ ] Không push campaign/ưu đãi/quảng cáo (test hợp đồng: không loại thông báo nào khác).
- [ ] Chế độ riêng tư của tenant bật → thân chung chung ("Bạn có thông báo mới từ <tên spa>"), không giờ hẹn, không nội dung tin.
- [ ] Chạm thông báo mở đúng màn (`/khach/lich-hen/<id>`, `/khach/tin-nhan`).

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-19: Màn Phase 2 sau cờ

**Là** chủ dự án, **tôi muốn** giao diện điểm thưởng, hạng, ưu đãi, Đơn hàng có sẵn nhưng ẩn tới khi Phase 2 có backend, **để** không làm lại giao diện (D1, D11).

**Tiêu chí nghiệm thu**
- [ ] Cờ `customer_app_phase2` tắt (mặc định): không hàng số điểm/lượt/tiết kiệm, không nhãn hạng, không ưu đãi; tab 3 = Lịch hẹn.
- [ ] Cờ bật: tab 3 = Đơn hàng (thẻ tổng chi tiêu, tab con Gói dịch vụ/Sản phẩm); Gói dịch vụ lấy từ gói liệu trình (giá tham khảo); phần chưa có backend (điểm, hạng, tiết kiệm, sản phẩm, tổng chi tiêu) hiện trạng thái trống/"—", **không dữ liệu giả** ở production.
- [ ] Cờ chỉ Super Admin bật qua gói; tenant không tự bật.
- [ ] Ảnh `make ui-shots` của các màn này dùng dữ liệu giả của công cụ (chặn API trong trình duyệt chụp), không phải dữ liệu production.

**Ưu tiên:** Could · **Ước lượng:** S

## US-KH-20: Tài khoản khách

**Là** khách, **tôi muốn** xem thông tin của mình và quản lý thông báo, đồng ý, đăng xuất, **để** tự kiểm soát.

**Tiêu chí nghiệm thu**
- [ ] Hiện tên, SĐT **dạng che** (`09xx xxx 123`), cơ sở chính; không sửa hồ sơ trong app ở Phase 1 (nhờ spa).
- [ ] Bật/tắt thông báo; rút đồng ý xem dữ liệu da; đăng xuất; liên hệ spa.
- [ ] Không có nút xóa tài khoản (yêu cầu xóa qua spa, ghi rõ).

**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S10

Thanh toán, công nợ, bán sản phẩm, tích điểm thật (Phase 2); OTP SMS; AI; tự đăng ký; app native; ảnh/tệp trong chat app; realtime Socket.IO cho khách; khách sửa hồ sơ; kế hoạch từng buổi của gói; link đặt lịch chung không xác minh (Q-38).
