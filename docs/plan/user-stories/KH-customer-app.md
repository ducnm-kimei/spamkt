# KH — App khách hàng (PWA `/khach/`)

Brief: §1, §4–8, §10, §13 · **Nguồn chuẩn: [U1–U16](../decisions/2026-12-07-customer-app-unified.md)** (thay D1–D12 và brief §1 riêng phần PWA) > [ADR 0002](../adr/0002-customer-app.md) > [G1–G5](../decisions/2026-12-16-multi-service-packages.md) (gói nhiều dịch vụ/catalog, 16/12/2026) · Sprint: S10–S14 · Mẫu: [`docs/design/customer-app/`](../../design/customer-app/README.md) (trừ tab Tin nhắn) · ERD: `erd.md` §18 · Quyền: `permissions.md` §7.12 · Wireframe: [`customer-app.md`](../wireframes/customer-app.md), [`customer-app-staff.md`](../wireframes/customer-app-staff.md) · Trạng thái: thiết kế · Cập nhật: 2026-12-16

Quy ước chung:
- App ở `https://<spa>.spa-co.shop/khach/` (dev `http://<tenant>.spa.localhost/khach/`). **Tenant chỉ theo Host đã kiểm**; mọi tham số spa/tenant từ client bị bỏ qua (U1).
- App chạy khi gói có tính năng `customer_app` **và** tenant bật trong Cài đặt › App khách hàng. Gói của spa thật mặc định không có (U14). Không chạy được thì mọi API `/api/portal/*` trả 404 `PORTAL_UNAVAILABLE`, `/khach/` hiện "App chưa mở".
- **Khách chỉ thấy dữ liệu của chính mình.** RLS cách ly tenant; mọi API riêng tư lọc thêm theo `customer_id` của phiên, không nhận `customerId` từ client. Khách B gọi id của khách A cùng tenant → 404; id của tenant khác → 404 (cùng thân lỗi).
- Phiên khách tách hoàn toàn khỏi phiên nhân viên (cookie, guard, bảng). JWT nhân viên gọi API portal riêng tư → 401; cookie khách gọi API nhân viên → 401.
- Audit/outbox cùng transaction, append-only; actor auth trước khi có phiên dùng account id với loại đối tượng rõ, clinical dùng customer id đã liên kết. Không mã/QR/ticket/token/mật khẩu/SĐT đầy đủ/nội dung nhạy cảm trong log/audit/outbox/history/preview/echo, kể cả echo đến sớm; queue dùng đường secret tạm thời bảo vệ riêng.
- Không có: thanh toán, OTP SMS, AI, chat/polling/unread/kênh App, tự hủy lịch, app native, campaign qua push. Có đăng ký khách mới sau xác minh (U9).
- Test không gọi Zalo thật (`FakeChannel`/SDK giả, bất biến 10).
- Theo [A1–A15](../decisions/2026-12-07-customer-app-owner-answers.md) (thắng khi mâu thuẫn): quyền A4, hiển thị dữ liệu da A3, nhắc gia hạn A5. V1 không có nhân viên gỡ liên kết hồ sơ.

## US-KH-01: Bật app khách theo gói và trong Cài đặt

**Là** Chủ sở hữu, **tôi muốn** bật/tắt app khách của spa, **để** chỉ mở cho khách khi đã chuẩn bị xong nội dung.

**Tiêu chí nghiệm thu**
- [ ] Given gói không có `customer_app` When mở Cài đặt › App khách hàng Then mục không hiện; gọi API cài đặt → 403 `PORTAL_DISABLED`; gọi `/api/portal/*` → 404 `PORTAL_UNAVAILABLE`.
- [ ] Given gói có `customer_app`, tenant chưa bật When khách mở `/khach/` Then trang "App chưa mở" (không tên khách, không danh sách); bật xong thì mở được ngay (không cache trạng thái tắt quá 60 giây).
- [ ] Tắt app: phiên khách còn hạn không dùng được (404) nhưng không bị xóa; bật lại chỉ phiên chưa thu hồi mới dùng tiếp. Sender mã xác minh theo US-KH-02; thông báo lịch chọn Zalo theo A15.
- [ ] Tenant tạm ngưng (Q-19 (a)) → như app tắt; kích hoạt lại không làm sống phiên khách tạo trước mốc cắt.
- [ ] Bật/tắt cần `portal.settings` phạm vi `all`; Quản lý `branch` → 403. Audit `portal.settings_changed` (chỉ tên trường đổi).
- [ ] Gói mặc định và "Dùng thử" không có `customer_app`; seed dev có `customer_app` và `customer_app_phase2`.

**Ưu tiên:** Must · **Ước lượng:** S

## US-KH-02: Thương hiệu và công bố cơ sở/dịch vụ

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** đặt logo, màu, ảnh bìa, giới thiệu và chọn cơ sở/dịch vụ công khai, **để** app mang thương hiệu spa và chỉ hiện những gì spa muốn (U2, U14).

**Tiêu chí nghiệm thu**
- [ ] Trường toàn tenant: tên hiển thị (1–80), logo (PNG/JPEG/WebP ≤ 2 MB, vuông ≥ 512 px), ảnh bìa (≤ 3 MB), màu chủ đạo (hex), giới thiệu (≤ 1.000), hiện giá tham khảo (mặc định tắt), lời nhắc trước buổi (≤ 300). Cần `portal.settings` `all`; không có cấu hình ngưỡng hủy.
- [ ] Given Owner có `portal.settings` `all` When chọn sender Then chỉ nhận account `zalo_personal` sẵn có, cùng tenant, active/connected; Manager/custom role không được chọn (403), account ngoài tenant → 404; server kiểm lại khi lưu/gửi, không tạo account mới.
- [ ] Màu không đạt tương phản AA với chữ trắng → server trả màu đã làm tối kèm cảnh báo; giao diện hiện xem trước.
- [ ] Công bố dịch vụ (toàn tenant, cần `all`): bật/tắt, mô tả công khai (≤ 1.000; khi bật lần đầu điền sẵn từ mô tả dịch vụ để nhân viên sửa), thứ tự. Dịch vụ lưu trữ tự mất khỏi phần công khai.
- [ ] Công bố cơ sở (cần `portal.settings` phủ cơ sở): bật/tắt, SĐT công khai (mặc định trống; nút "Dùng SĐT cơ sở"), link Zalo công khai (`https://zalo.me/…` hợp lệ), thứ tự. Quản lý cơ sở A sửa cơ sở B → 404.
- [ ] Điều khoản app khách (chỉ Chủ sở hữu): xem trước nội dung phiên bản đi cùng bản app khách; nút "Công bố điều khoản" đặt `termsVersion` để mở đăng ký, "Ngừng công bố" (có xác nhận) đặt `null` để khóa đăng ký qua `PUT /portal-settings` (audit `portal.settings_changed`); bản đang công bố không có trong app khách hiện tại → cảnh báo và cho công bố bản hiện tại. Khách đọc điều khoản tại `/khach/dieu-khoan`, có link từ màn đăng nhập; chưa công bố → form đăng ký khóa với thông báo "Đăng ký chưa mở. Hãy liên hệ spa.".
- [ ] Sale/KTV/Bác sỹ không thấy mục; gọi API → 403.
- [ ] Sửa dùng `version` (409 `VERSION_CONFLICT`); audit mỗi lần lưu (không ghi nội dung giới thiệu, SĐT).
- [ ] Ảnh lưu ở `tenants/<tenant_id>/portal/…`; tải lên sai loại/kích thước → 422; tenant B không đọc được ảnh tenant A qua key đoán.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-03: Xem spa khi chưa đăng nhập

**Là** khách, **tôi muốn** mở link spa và thấy ngay cơ sở, dịch vụ, giá tham khảo, nút gọi/Zalo, **để** tìm hiểu trước khi đặt lịch (U2).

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

## US-KH-05: Đăng ký, xác minh và đăng nhập SĐT + mật khẩu

**Là** khách, **tôi muốn** xác minh SĐT khi đăng ký/quên mật khẩu và đăng nhập thường ngày bằng SĐT + mật khẩu, **để** dùng tài khoản của mình (U6–U9).

**Tiêu chí nghiệm thu**
- [ ] Given SĐT đúng cú pháp When `auth/start` với purpose `register|reset` Then cùng 202/body, thời gian trung tính dù có/không CRM/account/Zalo hoặc hết quota; việc nền bất đồng bộ, sai cú pháp → 422.
- [ ] Rate limit HMAC theo SĐT/IP/tenant trước lookup/gửi; lookup ≤ 30/giờ/account (A16), cache tenant/account/SĐT, proof server giữ UID kèm account và globalId khi có. Sender Owner chọn ở US02 gửi qua queue per-account dưới chat tay; FakeChannel xác nhận không cần hội thoại có sẵn.
- [ ] Mã từ xa 6 số mặc định 5 phút/5 lần sai/resend 60 giây; đúng mới tiêu mã nguyên tử, cấp ticket ngắn hạn một lần bound tenant/SĐT/purpose. Mã lưu HMAC, ticket lưu digest; sai/hết hạn/đã dùng/khác purpose bị từ chối thống nhất.
- [ ] Ticket `register` mới mở form họ tên, mật khẩu Argon2id, đồng ý điều khoản; lưu thời điểm + phiên bản điều khoản.
- [ ] Mã đúng là đủ: tự liên kết theo SĐT → Zalo UID trên tài khoản gửi → globalId cùng tenant từ proof → tạo mới; cùng transaction với account/tiêu proof. Đã chat account khác và globalId khớp không tạo trùng; thiếu globalId giữ nhánh SĐT/UID. Định danh xung đột không ghi đè/gộp/cấp phiên, lỗi trung tính; không hỏi ngày sinh, không ghi đè tên hồ sơ có sẵn.
- [ ] Liên kết không thay thế hai đồng ý xem dữ liệu da; `customerId` từ client không mở hồ sơ nào. Gateway che mã trong echo trước khi ghi hàng đợi bền.
- [ ] Login thường ngày dùng SĐT + mật khẩu, lỗi thống nhất/khóa tăng dần; cookie `spa_portal` HttpOnly/Secure/SameSite=Lax/Path `/api/portal`, hạn tuyệt đối 90 ngày; reset chỉ nhận ticket `reset`, đích account/SĐT từ server (US07).
- [ ] Sender rớt/quota/không tìm thấy → hướng dẫn chung "Thử lại sau hoặc nhờ spa cấp mã tại quầy", không báo gửi thành công; không secret trong log/history/audit/echo/outbox (quy ước chung).

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-06: Mã/QR tại quầy và thu hồi phiên khách

**Là** Lễ tân/Sale có quyền, **tôi muốn** cấp mã/QR tại quầy trong hồ sơ khách, **để** hỗ trợ khi khách không nhận được mã qua Zalo (U8).

**Tiêu chí nghiệm thu**
- [ ] Nút trong hồ sơ khách khi gói có `customer_app`, tenant bật, người dùng có `customer.portal_invite` phủ khách. Thiếu quyền → nút ẩn, API 403; khách ngoài phạm vi → 404.
- [ ] Mã/QR một lần, hạn 15 phút, bound tenant/SĐT/purpose/hồ sơ/issuer đã kiểm scope; cấp lại vô hiệu proof cũ; đăng ký bằng mã quầy liên kết đúng hồ sơ cấp mã, không tạo phiên trực tiếp.
- [ ] Màn cấp mã chỉ hiện `XXXXXX`, Sale/người cấp không bao giờ thấy 6 chữ số; QR chỉ mở app khách (link công khai, không chứa mã). Chủ sở hữu và Quản lý (`customer.portal_code_view`) xem 6 chữ số qua nút "Xem mã" (giao diện S24-03b), mỗi lần xem ghi audit `portal.code_revealed` (không chứa mã); mã đã dùng/thay/hết hạn → 409 `PORTAL_CODE_UNAVAILABLE`.
- [ ] Gửi mã từ khung chat (S24-03a3): người có `customer.portal_invite` và `chat.send` cấp mã quầy hạn 5 phút từ hội thoại 1-1 Zalo (`POST /api/conversations/:id/portal-code`, body `purpose` + `confirmedCustomerId` phải khớp khách của hội thoại, sai → 409 `PORTAL_CONFIRM_MISMATCH`); server niêm `{mã, uid của hội thoại}` và gửi qua hàng đợi xác minh của đúng tài khoản Zalo của hội thoại, trả `delivery` `sent|not_sent|unknown`, không trả mã (nhân viên xem mã qua "Xem mã"); hội thoại nhóm/không khách → 409 `PORTAL_CONVERSATION_NOT_ELIGIBLE`, tài khoản chưa kết nối → 409 `PORTAL_CHANNEL_UNAVAILABLE`; không gửi được (`not_sent`) thì mã bị vô hiệu ngay; cấp lại sau 60 giây, tối đa 5/khách, 30/người, 200/tenant mỗi giờ (429). Audit `portal.code_issued` (`origin: conversation`) và `portal.code_delivered`.
- [ ] Trạng thái app/lần đăng nhập cần `customer.view` phủ khách; cấp mã và thu hồi cùng cần `customer.portal_invite` phủ khách; thiếu quyền → 403, ngoài khách/cơ sở/tenant → 404.
- [ ] "Đăng xuất app khách": thu hồi mọi phiên của khách; phiên bị thu hồi gọi API → 401 ngay.
- [ ] Hồ sơ hiện "Đã dùng app" + lần đăng nhập gần nhất (không thiết bị/IP).
- [ ] Audit `portal.code_issued` (kèm `origin`), `portal.code_revealed`, `portal.sessions_revoked` chỉ id/trạng thái; không mã/QR/secret. V1 không nút/API nhân viên gỡ liên kết.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-07: Phiên khách, đăng xuất, thu hồi

**Là** khách, **tôi muốn** giữ đăng nhập lâu và tự đăng xuất được, **để** tiện mà vẫn an toàn.

**Tiêu chí nghiệm thu**
- [ ] Phiên hạn tuyệt đối 90 ngày; quá hạn → 401, app về màn đăng nhập, giữ bản nháp đặt lịch.
- [ ] Đăng xuất: thu hồi phiên hiện tại, xóa cookie, hủy đăng ký push của phiên.
- [ ] Given ticket `reset` hợp lệ When đổi mật khẩu Then tiêu ticket, đổi credentials và thu hồi mọi phiên cũ cùng transaction; replay ticket bị từ chối, phiên cũ → 401; giữ bản nháp đặt lịch không chứa PII.
- [ ] Gộp khách (S3-11): phiên liên quan bị thu hồi; đăng nhập lại chỉ vào hồ sơ còn lại khi server xác lập ownership hợp lệ, không tự mở quyền từ SĐT/gỡ định danh.
- [ ] Thu hồi vĩnh viễn (không bỏ thu hồi được, trigger DB).
- [ ] JWT nhân viên dùng cho `/api/portal/me` → 401; cookie `spa_portal` dùng cho `/api/customers` → 401.
- [ ] Phiên tenant A dùng trên host tenant B → 401 (tra digest trong `withTenant` của host).

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-08: Trang chủ của khách đã đăng nhập

**Là** khách, **tôi muốn** thấy tên mình, lối tắt, lịch hẹn sắp tới và liệu trình đang dùng, **để** nắm nhanh việc của mình ở spa.

**Tiêu chí nghiệm thu**
- [ ] Hero: chữ lồng + tên hiển thị (không SĐT); hàng số điểm/lượt/tiết kiệm và nhãn hạng **ẩn** khi cờ `customer_app_phase2` tắt (U12).
- [ ] Lối tắt: Liệu trình, Lịch hẹn (cờ tắt) / Đơn hàng (cờ bật), Gọi/Mở Zalo cơ sở công bố, Đặt lịch; không có hộp chat.
- [ ] "Lịch hẹn sắp tới": lịch gần nhất Chờ duyệt/Đề xuất giờ khác/Đã xác nhận của chính khách; không có → trạng thái trống + "Đặt lịch".
- [ ] "Liệu trình của tôi": tối đa 2 gói đang dùng + "Xem tất cả".
- [ ] Ưu đãi đổi điểm chỉ khi cờ Phase 2 bật.
- [ ] Không có dữ liệu da trên trang chủ.

**Ưu tiên:** Must · **Ước lượng:** S

## US-KH-09: Nhân viên quản lý gói liệu trình trong hồ sơ khách

**Là** Sale/Quản lý có quyền, **tôi muốn** tạo gói liệu trình nhiều dịch vụ cho khách (chọn từ catalog hoặc nhập tay, số buổi từng dịch vụ, hạn dùng, giá tham khảo), **để** theo dõi số buổi còn lại mà không cần hệ thống thu tiền (U11; G1, G3, G5).

**Tiêu chí nghiệm thu**
- [ ] Tạo: tiêu đề (chép từ catalog hoặc nhập tay), **1–5 dịch vụ đang hoạt động** (G5), mỗi dòng số buổi 1–100, hạn dùng (tùy chọn, ≥ hôm nay giờ VN), cơ sở (một cơ sở hoặc mọi cơ sở), giá tham khảo (tùy chọn, chỉ hiển thị), ghi chú nội bộ (≤ 500, không hiện cho khách). Chọn gói từ catalog (US-KH-21) → snapshot các dòng, được chỉnh số buổi trước khi lưu (custom 4+6, G1); gói nhập tay nhập dòng trực tiếp. Cần `customer.package` phủ khách.
- [ ] Sửa hạn dùng, giá tham khảo, ghi chú, tiêu đề (dùng `version`); dịch vụ/số buổi từng dòng **không đổi khi đã có lượt dùng** (409 `PACKAGE_IN_USE`); hủy gói có lý do (trạng thái `cancelled`, giữ lịch sử).
- [ ] Chỉnh tay: "Trừ 1 buổi" (chọn dòng dịch vụ, lý do bắt buộc) và "Hoàn 1 buổi" (đảo đúng một lượt của đúng dòng, lý do bắt buộc); không hoàn quá số đã dùng của dòng; ghi lượt append-only, không sửa/xóa lượt.
- [ ] Không có trường số tiền đã trả, công nợ, thanh toán.
- [ ] Hồ sơ khách: tab/mục "Liệu trình" (đang dùng, đã xong, hết hạn, đã hủy), tiến độ **từng dòng dịch vụ x/y + tổng gói**, lịch sử lượt (lịch hẹn, ngày, tự động/tay, dòng dịch vụ, người). Xem cần `customer.view` phủ khách.
- [ ] Ngoài phạm vi → 404; thiếu quyền → 403; tenant khác → 404. Audit `customer.package_created|updated|cancelled|adjusted`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-10: Tự trừ buổi khi lịch hoàn thành

**Là** Quản lý, **tôi muốn** mỗi lịch hẹn hoàn thành tự trừ 1 buổi của đúng dòng dịch vụ trong gói, **để** không phải trừ tay (U11; G1, G4).

**Tiêu chí nghiệm thu**
- [ ] Given khách có gói `active` còn buổi, còn hạn, có dòng dịch vụ khớp dịch vụ của lịch (và cùng cơ sở nếu gói gắn cơ sở) When lịch chuyển Hoàn thành Then một lượt tự trừ gắn `appointment_id` và `package_item_id`; gói hết **mọi** dòng → `completed`.
- [ ] Một lịch hẹn một dịch vụ (G4) trừ đúng 1 dòng; dòng khác dịch vụ không trừ; dòng hết buổi → gói kế tiếp cùng dịch vụ.
- [ ] Nhiều gói phù hợp → gói hạn gần nhất trước (không hạn sau cùng), rồi gói tạo trước, rồi dòng tạo trước.
- [ ] Sự kiện `appointment.completed` tới hai lần → một lượt (unique `(tenant_id, appointment_id)`).
- [ ] Không gói/dòng nào khớp → không làm gì, không lỗi. Gói hết hạn → không trừ.
- [ ] Handler ghép vào chỗ ghép `appointment.completed` hiện có (campaign, kho): lỗi gói không làm hỏng campaign/kho và ngược lại; payload sự kiện không đổi; test campaign và kho giữ nguyên kỳ vọng.
- [ ] Worker tắt lúc phát sự kiện → đối soát 48 giờ theo tenant trừ bù (chỉ lịch hoàn thành sau mốc triển khai, không trừ bù lịch cũ).
- [ ] Lịch không đổi `version`; chạy trong `withTenant`; tenant khác không bị chạm.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-11: Nhắc gia hạn gói

**Là** Sale có quyền, **tôi muốn** thấy khách sắp hết buổi hoặc sắp hết hạn gói, **để** tư vấn gia hạn (U11).

**Tiêu chí nghiệm thu**
- [ ] Given gói `active` còn ≤ 1 buổi **tổng các dòng** (G2) Then hiện "Sắp hết" trong hồ sơ/danh sách/app (A5); còn 2 buổi thì không, kể cả sắp tới hạn ngày hay một dòng riêng đã hết.
- [ ] Không tự gửi tin Zalo hay push quảng cáo (U13).
- [ ] Hết hạn còn buổi → trạng thái hiển thị "Hết hạn" (tính theo ngày giờ VN), không trừ tiếp.

**Ưu tiên:** Should · **Ước lượng:** S

## US-KH-12: Khách xem liệu trình và tiến độ

**Là** khách, **tôi muốn** xem các gói liệu trình, số buổi đã làm/còn lại theo từng dịch vụ, buổi tiếp theo, **để** theo dõi quá trình điều trị (G1).

**Tiêu chí nghiệm thu**
- [ ] Tab Liệu trình: thẻ tổng (gói đang có, buổi đã làm, buổi còn lại); thẻ từng gói (tiêu đề, nhãn Đang dùng/Xong/Hết hạn/Sắp hết theo **tổng gói** (G2), hạn dùng, buổi tới) kèm **tiến độ từng dòng dịch vụ x/y**.
- [ ] Chi tiết gói: dòng thời gian buổi đã làm (ngày, tên dịch vụ của lịch), buổi sắp tới (lịch đã đặt cùng dịch vụ, giờ, cơ sở, lời nhắc chung của spa), buổi chưa làm "Buổi N".
- [ ] Gói đã hủy không hiện; giá tham khảo và ghi chú nội bộ của gói không hiện ở tab này.
- [ ] Phần không phải dữ liệu da (tiến độ, ngày) hiện **không cần** đồng ý dữ liệu da.
- [ ] Gói của khách khác cùng tenant (id đoán) → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-13: Khách xem dữ liệu da của chính mình

**Là** khách đã liên kết hợp lệ, **tôi muốn** xem ảnh trước/sau, điểm sức khỏe da, mức sắc tố và ghi chú của buổi đã làm, **để** thấy kết quả điều trị (U10).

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

**Là** KTV/Bác sỹ có quyền ghi dữ liệu da, **tôi muốn** nhập điểm sức khỏe da, mức sắc tố cho buổi và chọn ghi chú/ảnh nào chỉ nội bộ, **để** khách thấy đúng thứ nên thấy (U10).

**Tiêu chí nghiệm thu**
- [ ] Chỉ số buổi gắn lịch hẹn của khách: điểm 0–100 (số nguyên), mức sắc tố `low|medium|high`; lưu mã hóa; cần `customer.clinical.note` phủ khách; audit.
- [ ] Ghi chú buổi và ảnh có công tắc "Chỉ nội bộ"; mặc định cho mục mới do Chủ sở hữu cài toàn spa (A3; chưa cài: ảnh hiện, ghi chú ẩn), dữ liệu có trước ẩn; cả hai consent hợp lệ mới mở.
- [ ] Ảnh mới chọn được lịch hẹn (buổi) để gắn vào dòng thời gian của khách.
- [ ] Đổi hiển thị ghi audit (`customer.clinical_visibility_changed`); thiếu quyền → 403; ngoài phạm vi → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-15: Khách xem và quản lý lịch hẹn

**Là** khách, **tôi muốn** xem lịch sắp tới/lịch sử, chấp nhận đề xuất giờ hoặc liên hệ spa, **để** chủ động lịch của mình (U5).

**Tiêu chí nghiệm thu**
- [ ] Tab Lịch hẹn (cờ Phase 2 tắt): Sắp tới (Chờ duyệt, Đề xuất giờ khác, Đã xác nhận) và Lịch sử (Hoàn thành, Đã hủy, Từ chối, Vắng mặt), phân trang cursor; mỗi lịch: dịch vụ, cơ sở, giờ (giờ VN), trạng thái. Không ghi chú nội bộ, không tên KTV (trừ khi spa bật sau này), không lịch của khách khác.
- [ ] Given phiên/ownership hợp lệ When chấp nhận đề xuất giờ Then cùng luật với link token, kiểm version/khả dụng; lịch vừa đổi → 409, không thêm cạnh máy trạng thái (Q-37 (a)).
- [ ] Không có nút/route tự hủy ở bất kỳ trạng thái; Gọi/Mở Zalo cơ sở để nhờ hủy/đổi; không ngưỡng hủy. Luồng booking token cũ giữ nguyên.
- [ ] Lịch của khách khác → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-16: Đặt lịch trong app

**Là** khách, **tôi muốn** chọn dịch vụ, cơ sở, giờ khi chưa đăng nhập và chỉ đăng nhập khi bấm đặt, **để** đặt nhanh (U5).

**Tiêu chí nghiệm thu**
- [ ] Chưa đăng nhập: chọn cơ sở công bố → dịch vụ công bố có ở cơ sở → ngày → giờ trống (`/api/portal/public/slots`, không giữ chỗ). Bản nháp trong `sessionStorage` (`khach:booking-draft:v1` (chỉ branchId, serviceId, startsAt, savedAt; không ghi chú)), không dữ liệu cá nhân.
- [ ] Bấm "Đặt lịch" → đăng nhập (US-KH-05) → quay lại bản nháp → server kiểm phiên + ownership customer hợp lệ + công bố + khả dụng **trước giữ chỗ** 15 phút loại `portal` → xác nhận (ghi chú ≤ 500) → Chờ duyệt, nguồn `customer_app`, push nhân viên theo quyền; chưa xác lập ownership không được giữ/gửi.
- [ ] Giờ vừa bị lấy → 409 `SLOT_TAKEN`, app hiện giờ khác; dịch vụ/cơ sở bị gỡ công bố → 404 và xóa nháp.
- [ ] Idempotency-Key: bấm hai lần → một lịch. Hai khách cùng giờ cuối → một người thắng (Postgres thật).
- [ ] Tối đa 3 lịch Chờ duyệt mở từ app mỗi khách → 409 `TOO_MANY_PENDING`.
- [ ] Link token cũ `/dat-lich/<token>` chạy như cũ (test hồi quy). Không có đường đặt lịch không đăng nhập (Q-38 vẫn đóng).

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-17: Gọi hoặc mở Zalo cơ sở

**Là** khách, **tôi muốn** gọi hoặc mở Zalo cơ sở, **để** liên hệ spa bằng kênh bên ngoài (U4).

**Tiêu chí nghiệm thu**
- [ ] Given liên hệ cơ sở đã công bố When bấm Gọi/Mở Zalo Then mở `tel:`/URL Zalo được kiểm; nhiều cơ sở thì chọn cơ sở, không cần đăng nhập.
- [ ] Không có liên hệ công khai → trạng thái trống; mở ứng dụng ngoài thất bại → hướng dẫn sao chép liên hệ công khai, không báo đã gửi tin.
- [ ] Không tab Tin nhắn, composer, polling/unread, route chat hay AppChannel; không truyền token/SĐT khách/clinical sang link ngoài; loại kênh hiện có giữ nguyên.

**Ưu tiên:** Must · **Ước lượng:** S

## US-KH-18: Thông báo đẩy cho khách

**Là** khách, **tôi muốn** nhận thông báo lịch qua Zalo và Web Push, **để** không bỏ lỡ lịch hẹn (U13).

**Tiêu chí nghiệm thu**
- [ ] Xin quyền thông báo riêng sau cài PWA hoặc khi khách chủ động bật; không xin khi mở app, không gộp với quyền cài PWA.
- [ ] Subscription/audience khách tách nhân viên, gắn account + session; kiểm lại phiên và linked customer sở hữu lịch lúc gửi/mở; phiên thu hồi/hết hạn → không gửi, đăng xuất → xóa đăng ký.
- [ ] Chỉ lịch được duyệt/đổi/đề xuất giờ/từ chối/hủy/nhắc trước giờ (mốc S5); khách B cùng tenant, tenant khác và nhân viên không nhận push khách A.
- [ ] Zalo qua sender US02 kể cả chưa có hội thoại, queue per-account dưới chat tay, chống trùng/đúng người nhận; sender rớt/quota/lỗi → manager thấy "Chưa báo khách", app luôn có trạng thái thực; queued hoặc push thành công không xóa nhãn lỗi Zalo.
- [ ] Không push campaign/ưu đãi/quảng cáo (test hợp đồng: không loại thông báo nào khác).
- [ ] Chế độ riêng tư của tenant bật → thân chung chung ("Bạn có thông báo mới từ <tên spa>"), không giờ hẹn/nội dung nhạy cảm.
- [ ] Chạm thông báo mở `/khach/lich-hen/<id>` qua guard; phiên đã thu hồi → 401/đăng nhập, sai chủ sở hữu → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-KH-19: Màn Phase 2 sau cờ

**Là** chủ dự án, **tôi muốn** giao diện điểm thưởng, hạng, ưu đãi, Đơn hàng có sẵn nhưng ẩn tới khi Phase 2 có backend, **để** không làm lại giao diện (U12).

**Tiêu chí nghiệm thu**
- [ ] Cờ `customer_app_phase2` tắt (mặc định): không hàng số điểm/lượt/tiết kiệm, không nhãn hạng, không ưu đãi; tab 3 = Lịch hẹn.
- [ ] Cờ bật: tab 3 = Đơn hàng (thẻ tổng gồm **Tổng chi tiêu** = tổng dòng đơn `active` gồm dịch vụ, gói và sản phẩm, và **Số dư** = `creditAvailableVnd` là tiền khách đã trả chưa gắn đơn active, giữ nguyên khi đổi tab; bốn tab con Liệu trình / Sản phẩm / Thanh toán / Lịch sử thu tiền — S20-04 theo [T1–T5](../decisions/2026-12-16-customer-orders-payments.md), khách chỉ xem của chính mình; Liệu trình lấy gói đã mua và buổi dịch vụ lẻ đã hoàn thành từ `GET me/treatment-history` (buổi đã trừ từ gói không lặp lại, không lấy dòng dịch vụ lẻ theo đơn), Sản phẩm lấy đơn dòng sản phẩm bán lẻ từ `GET me/orders?tab=product`, Thanh toán hiển thị cây theo từng đơn (dịch vụ, gói và sản phẩm; đã trả, còn nợ, khoản thu gắn đơn kể cả dòng `credit` "Trừ số dư") từ `GET me/orders` (không lọc tab), Lịch sử thu tiền lấy `GET me/payments` **chỉ các lần thu thật tiền mặt/chuyển khoản/thẻ và đảo thu** (không gồm dòng `credit` "Trừ số dư") kèm các dòng dịch vụ/gói/sản phẩm để biết thu cho dịch vụ nào); điểm/hạng/tiết kiệm (chưa có backend) hiện trạng thái trống/"—", **không dữ liệu giả** ở production.
- [ ] Cờ chỉ Super Admin bật qua gói; tenant không tự bật.
- [ ] Ảnh `make ui-shots` của các màn này dùng dữ liệu giả của công cụ (chặn API trong trình duyệt chụp), không phải dữ liệu production.

**Ưu tiên:** Could · **Ước lượng:** S

## US-KH-20: Tài khoản khách

**Là** khách, **tôi muốn** xem thông tin của mình và quản lý thông báo, đồng ý, đăng xuất, **để** tự kiểm soát.

**Tiêu chí nghiệm thu**
- [ ] Tab thứ tư luôn là Tài khoản: Trang chủ / Liệu trình / Lịch hẹn (hoặc Đơn hàng theo cờ) / Tài khoản; tên, SĐT **dạng che** (`09xx xxx 123`), lấy từ hồ sơ đã liên kết.
- [ ] Đổi mật khẩu cần xác thực mật khẩu hiện tại; quên mật khẩu qua start/verify/ticket `reset` US05/07. Bật/tắt push của phiên; rút `portal_clinical_view` → lần xem sau 403; logout → phiên 401 và ngừng push; Gọi/Mở Zalo spa.
- [ ] Không có nút xóa tài khoản (yêu cầu xóa qua spa, ghi rõ).

**Ưu tiên:** Should · **Ước lượng:** S

## US-KH-21: Catalog gói dịch vụ — quản trị, ảnh, import Excel, công bố app khách

**Là** Chủ sở hữu/Quản lý có quyền, **tôi muốn** định nghĩa gói dịch vụ bán sẵn (tên, mô tả, ảnh, giá tham khảo, 1–5 dịch vụ kèm số buổi), **để** nhân viên chọn nhanh khi bán gói cho khách và khách xem gói trên app (G3).

**Tiêu chí nghiệm thu**
- [ ] Quản trị trong Cài đặt › Đặt lịch › Gói dịch vụ: cần `booking.settings` `all` (Q-40 (1a), như danh mục dịch vụ); tên 1–120 không trùng khi đang dùng, mô tả ≤ 1.000, ảnh (png/jpg/webp, khuôn `portal-assets`), giá tham khảo tùy chọn, 1–5 dòng dịch vụ `active` kèm số buổi 1–100; lưu trữ thay xóa (`archived`), khôi phục được.
- [ ] Import từ file `.xlsx` (tải mẫu, preview → confirm, ≤ 5 MB, ≤ 5.000 dòng, chống công thức như import khách S7): mỗi dòng file một dịch vụ (tên gói, mô tả, giá, tên dịch vụ, số buổi), gộp theo tên gói; lỗi dòng: > 5 dịch vụ/gói, dịch vụ trùng trong gói, tên dịch vụ không khớp dịch vụ `active`, số buổi ngoài 1–100; trùng tên gói `active` → cập nhật định nghĩa giữ id; ảnh không trong file, tải tay sau. Audit `booking.package_catalog_imported` chỉ đếm theo kết quả.
- [ ] Công bố lên app khách trong Cài đặt › App khách hàng: cần `portal.settings`, đúng khuôn công bố dịch vụ (`portal_packages`: `published`, mô tả công khai, thứ tự); khách chỉ thấy gói `active` đã công bố có **mọi** dịch vụ còn `active`; giá theo cờ hiện giá của spa.
- [ ] App khách (chưa đăng nhập cũng xem được): mục "Gói dịch vụ" trên trang chủ + trang danh sách/chi tiết (ảnh, mô tả, các dịch vụ kèm số buổi, giá tham khảo nếu bật); ảnh URL ký 1 giờ; không có nút mua/thanh toán.
- [ ] Chọn gói từ catalog khi bán (US-KH-09): snapshot tiêu đề + giá + các dòng sang gói khách, chỉnh được trước khi lưu; sửa/lưu trữ catalog sau đó không đổi gói đã bán.

**Ưu tiên:** Must · **Ước lượng:** L

## US-KH-22: Trang giới thiệu gói, dịch vụ, sản phẩm và lưu ý số điện thoại (22/12/2026)

**Là** khách (đã hoặc chưa đăng nhập), **tôi muốn** xem một trang những gì spa đang cung cấp, **để** chọn trước khi đặt lịch.

- [ ] `/khach/gioi-thieu` không cần đăng nhập, có link từ trang chủ khách vãng lai và trang chủ khách đã đăng nhập; gồm gói dịch vụ, dịch vụ, sản phẩm đã công bố, lọc theo loại; bộ lọc luôn có đủ **Tất cả / Gói dịch vụ / Dịch vụ / Sản phẩm** (tab rỗng hiện trạng thái trống trong mục, không ẩn tab); nút liên kết từ trang chủ thẳng hàng/rộng bằng cột nội dung; không có mua/thanh toán.
- [ ] Sản phẩm mặc định ẩn. Công bố trong Cài đặt › App khách hàng, cần `portal.settings` `all`, đúng khuôn gói (`portal_products`: công bố, mô tả công khai, thứ tự). Chỉ sản phẩm bán lẻ còn `active`; loại khác, đã lưu trữ, tenant khác → 404.
- [ ] Ảnh sản phẩm/dịch vụ (22/12/2026): spa upload ảnh PNG/JPEG/WebP ≤ 3 MB, tối thiểu 600×400 cho từng sản phẩm (quản lý kho) và từng dịch vụ (Cài đặt › Đặt lịch › Dịch vụ), xem trước/thay/xoá được; ảnh lưu private, trả signed URL ngắn hạn; thumbnail hiển thị trong danh sách quản lý kho/dịch vụ và trên app khách (`/khach/gioi-thieu` tab Sản phẩm/Dịch vụ, `/khach/dich-vu/[id]`); sản phẩm/dịch vụ chưa công bố hoặc tenant khác không lộ ảnh qua API công khai, không trả khoá lưu trữ.
- [ ] Giá theo cờ hiện giá của spa; không trả tồn kho, giá vốn, mã sản phẩm.
- [ ] Bước nhập số điện thoại của đăng ký và quên mật khẩu hiện lưu ý: cần đã kết bạn với Zalo nhắn tin của spa, hoặc Zalo không chặn tin nhắn từ người lạ.
- [ ] Trang chủ khách đã đăng nhập không hiện lịch hẹn đã qua giờ kết thúc, dù trạng thái còn mở (tab Lịch hẹn không đổi).
- [ ] Đơn hàng › Liệu trình: bấm gói (chưa hủy) mở chi tiết, có "Lịch sử sử dụng dịch vụ" theo ngày và tên dịch vụ.

## Ngoài phạm vi S10–S14

Thanh toán, công nợ, bán sản phẩm, tích điểm thật (Phase 2); OTP SMS; AI; app native; chat app; realtime Socket.IO cho khách; khách sửa hồ sơ; nhân viên gỡ liên kết V1; kế hoạch từng buổi của gói; gói dùng chung không cố định tỉ lệ (pool, G1); hơn 5 dịch vụ trong một gói (G5); một buổi làm nhiều dịch vụ (G4); link đặt lịch chung không xác minh (Q-38).

## Truy vết kiểm chứng tương lai (không phải test đã chạy)

S10-27 sở hữu định nghĩa task; không giả định tên file test đã có. Mỗi hàng là ca tự động tương lai; S14-03 tích hợp toàn luồng, S14-04 UAT thiết bị thật.

| Story | Sprint / ca kiểm chứng cụ thể |
| --- | --- |
| US-KH-01 | S10: gói/toggle/cutoff → 403/404, bật lại không hồi sinh phiên đã thu hồi |
| US-KH-02 | S10: settings scope/version/upload/publication; Owner chọn sender hợp lệ, Manager bị từ chối |
| US-KH-03 | S10: public allowlist, id chưa công bố/khác tenant → 404, catalog trống |
| US-KH-04 | S10: hai thứ tự cài SW, scope/cache riêng, dismiss 7 ngày, offline không PII |
| US-KH-05 | S11: start trung tính, lookup FakeChannel/quota, code/ticket/purpose/replay; tự liên kết SĐT/Zalo ID/tạo mới |
| US-KH-06 | S11: counter proof 15 phút một lần, cấp lại/revoke/status và 4 ca scope |
| US-KH-07 | S11: phiên 90 ngày, logout/reset/gộp/cutoff, 401 và tách guard nhân viên |
| US-KH-08 | S13: home chỉ đúng khách, contact shortcut, lịch/gói trống không dữ liệu giả |
| US-KH-09 | S13: quyền/scope gói, 1–5 dòng dịch vụ, version, append-only chỉnh/đảo buổi theo dòng, không thanh toán |
| US-KH-10 | S13: replay completion một lượt, khớp dịch vụ của lịch với đúng dòng, chọn hạn gần nhất, đối soát/cô lập handler |
| US-KH-11 | S13: biên ngưỡng tổng gói (G2), hết hạn giờ VN, không gửi quảng cáo |
| US-KH-12 | S13: tiến độ từng dòng từ ledger, khách khác 404, không lộ ghi chú/giá nội bộ |
| US-KH-13 | S13: linked ownership + dual consent, audit mỗi view/rollback, ảnh ký ≤ 300 giây/no-store |
| US-KH-14 | S13: clinical scope/consent, chỉ số mã hóa, internal/visibility chưa chốt không trả |
| US-KH-15 | S12: proposal version/khả dụng, chỉ chủ lịch chấp nhận, không self-cancel, token hồi quy |
| US-KH-16 | S12: auth/ownership trước hold 15 phút, concurrency/idempotency/3 pending, token hồi quy |
| US-KH-17 | UI liên hệ ngoài app (S10/S13), S14-03 tích hợp: chọn cơ sở, tel/Zalo, thiếu liên hệ/lỗi mở, không secret |
| US-KH-18 | S12: recipient/privacy/session revoke, sender lỗi/quota → Chưa báo khách, push không thay trạng thái Zalo |
| US-KH-19 | S13: cờ tenant bật/tắt, Phase 2 trống, không backend bán hàng/dữ liệu giả |
| US-KH-20 | S11–S13: tab Account, masked phone/password/reset, push/consent/logout và unlinked |
| US-KH-21 | S13-08: quyền `booking.settings`/`portal.settings`, ảnh khuôn portal-assets, import preview/confirm cập nhật giữ id, công bố ẩn khi dịch vụ lưu trữ, snapshot khi bán |

| Biên dữ liệu / lỗi (test tương lai S11–S14) | Kỳ vọng |
| --- | --- |
| Khác tenant/khách/cơ sở | 404 hoặc từ chối scope hiện có; thiếu quyền chức năng staff → 403 |
| Phiên thu hồi | 401, không push, bật lại app/quyền không phục hồi |
| SĐT đã có hồ sơ | Tự liên kết, không hỏi thêm |
| Proof trùng/hết hạn/sai purpose | Từ chối, không tạo thêm ticket/phiên hay đảo trạng thái kết thúc |
| SĐT lạ/CRM trống | Sau xác minh tạo customer + identity + account cùng transaction |
| Catalog trống/sender không sẵn sàng/quota | Empty/fallback thật, mã quầy/liên hệ; không báo thành công giả |
