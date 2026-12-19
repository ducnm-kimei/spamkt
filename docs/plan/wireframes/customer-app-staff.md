# Wireframe: app khách hàng — màn phía nhân viên

Brief: §5, §7, §8 · Story: US-KH-01, -02, -06, -09…11, -14, -18 · Vai trò: Chủ sở hữu, Quản lý, Sale, KTV/Bác sỹ (theo quyền) · Chuẩn: `decisions/2026-12-07-customer-app-unified.md` U1–U16 > ADR 0002 §3–8/11; ERD §18, permissions §7.12 · Cập nhật: 2026-12-07

**Chuẩn hình ảnh:** demo nhân viên `docs/design/demo/` (`Management.tsx` `Settings` cho Cài đặt; `Customers.tsx` `CustomerDetail` cho hồ sơ khách; `Chat.tsx` cho hộp chat). Khung app: `app-shell.md`. Màn phía nhân viên **không** dùng mẫu app khách (trừ khối "Xem trước" ở §1). Mọi nút ẩn khi thiếu quyền nhưng server vẫn kiểm; lỗi 403/404/409 hiện tiếng Việt.

## 1. Cài đặt › App khách hàng (tab mới trong Cài đặt)

```
┌─ Cài đặt ──────────────────────────────────────────────────────────────────────────┐
│ Chung | Kết nối Zalo | Đặt lịch | Kho | [App khách hàng] | Thông báo                 │
├────────────────────────────────────────────────────────────────────────────────────┤
│ [1] App khách hàng                            [ ◯━ Đang tắt ]   ▸ Mở app (/khach/) │
│     Link cho khách: https://lavender.spa-co.shop/khach/   [Sao chép] [QR]           │
│ ┌ Thương hiệu ─────────────────────────────┐ ┌ [2] Xem trước (390 px) ──────────┐ │
│ │ Tên hiển thị   [Lavender Spa & Clinic  ] │ │ ┌───────────────────────────┐    │ │
│ │ Logo           ▢ [Tải lên] vuông ≥512px  │ │ │ (logo) LAVENDER SPA       │    │ │
│ │ Ảnh bìa        ▢ [Tải lên] 16:9          │ │ │ ▢ ảnh bìa                 │    │ │
│ │ Màu chủ đạo    [#b6457f] ■ [3]           │ │ │ [Đặt lịch][Gọi][Zalo]     │    │ │
│ │ Giới thiệu     [                       ] │ │ └───────────────────────────┘    │ │
│ │ [ ] Hiện giá tham khảo                   │ └──────────────────────────────────┘ │
│ │ Sender Zalo [Chọn account sẵn có ▾] [6] │                                      │
│ │ Lời nhắc trước buổi [Đến sớm 10 phút…  ] │                                      │
│ └──────────────────────────────────────────┘                                      │
│ ┌ [4] Cơ sở công khai ─────────────────────────────────────────────────────────┐ │
│ │ Cơ sở          Công khai   SĐT công khai          Link Zalo           Thứ tự  │ │
│ │ Cơ sở Quận 1   [✓]         [028 xxxx] Dùng SĐT CS  [zalo.me/…]         [1]    │ │
│ │ Cơ sở Thủ Đức  [ ]         [         ]             [          ]        [2]    │ │
│ └──────────────────────────────────────────────────────────────────────────────┘ │
│ ┌ [5] Dịch vụ công khai ───────────────────────────────── [Tìm dịch vụ…]  ──────┐ │
│ │ Dịch vụ              Nhóm          Công khai  Mô tả công khai          Thứ tự  │ │
│ │ Trị nám Melasma      Điều trị      [✓]        [Sửa ✎] (đã điền sẵn)    [1]    │ │
│ │ Trẻ hóa HIFU         Nâng cơ       [✓]        [Sửa ✎]                  [2]    │ │
│ └──────────────────────────────────────────────────────────────────────────────┘ │
│                                                         [Hủy]  [Lưu thay đổi]     │
└────────────────────────────────────────────────────────────────────────────────────┘
```

1. Tab cần gói có `customer_app`; cài đặt chung chỉ Owner/Manager có `portal.settings`; toàn tenant cần `all`, cơ sở cần scope phủ cơ sở. Scope/grant đã chốt (A4). Link/QR `/khach/` công khai không phải proof đăng nhập. Bật khi catalog trống → cảnh báo trang trống, vẫn cho bật; không cấu hình khách tự hủy.
2. Xem trước dùng token của app khách với màu đang chọn (khung 390 px, không gọi API khách).
3. Màu không đạt AA → hiện màu đã làm tối + chú thích.
4. Quản lý `branch` chỉ thấy/sửa dòng cơ sở trong phạm vi; khối Thương hiệu và Dịch vụ chỉ đọc (`all` mới sửa).
5. Bật công bố lần đầu điền sẵn mô tả công khai từ mô tả dịch vụ, mở hộp sửa để nhân viên xem lại trước khi lưu. Dịch vụ lưu trữ không có trong bảng.
6. Chỉ Owner `portal.settings` all chọn account `zalo_personal` sẵn có cùng tenant, active/connected, chỉ để gửi mã (thông báo lịch theo A15); không tạo account mới. Manager/custom role không sửa được (403); server kiểm lại khi lưu/gửi. Chưa có account hợp lệ → "Chưa cấu hình sender", hướng dẫn Owner tới Kết nối Zalo.
- Mobile 390 px: khối xếp dọc, bảng thành danh sách thẻ; xem trước ẩn sau nút "Xem trước".
- Lưu: một PUT mỗi khối có `version`; 409 → "Cài đặt vừa được người khác đổi, tải lại".
- Khối "Điều khoản app khách" (chỉ Chủ sở hữu; người khác chỉ xem trước và thấy dòng chỉ Owner): hiện trạng thái đã/chưa công bố, xem trước nội dung điều khoản dành cho khách kèm cảnh báo bản nháp, nút "Công bố điều khoản" (hoặc "Công bố bản hiện tại" khi bản đang công bố không có trong app khách) và "Ngừng công bố" (có xác nhận). Công bố mở form đăng ký; ngừng công bố khóa form với "Đăng ký chưa mở. Hãy liên hệ spa.". Khách đọc cùng nội dung tại `/khach/dieu-khoan`, link từ màn đăng nhập.

## 2. Hồ sơ khách › "App khách hàng" (mã/QR tại quầy, U8)

```
┌─ Nguyễn Thu Hà ─── 09xx xxx 123 ──────────────── [Tạo lịch hẹn] [Cấp mã/QR] [1]      ┐
│ App khách: Đã dùng · đăng nhập gần nhất 03/12/2026 [2]          [Đăng xuất app khách]│
└──────────────────────────────────────────────────────────────────────────────────────┘

 Hộp thoại "Mã xác minh tại quầy" [3]
┌──────────────────────────────────────────┐
│ Mục đích: [Đăng ký / Đặt lại MK ▾]      │
│ SĐT đã kiểm: 09xx xxx 123               │
│ [Tạo mã] → XXXXXX                       │
│ [Xem mã] → 482913 [Sao chép mã] [Ẩn mã] │
│ Mã quầy hạn 15 phút.                    │
│ Mã này liên kết đúng hồ sơ đang mở.     │
│                                [Đóng]  │
└──────────────────────────────────────────┘
```

1. Hiện khi gói có `customer_app`, app bật, người dùng có `customer.portal_invite` phủ khách.
2. "Chưa dùng app" / "Đã dùng · đăng nhập gần nhất <ngày>"; GET status cần `customer.view` phủ khách, không thiết bị/IP. Thu hồi phiên cùng quyền `customer.portal_invite` như cấp mã, có xác nhận; phiên cũ → 401 vĩnh viễn, ngừng push.
3. Proof bound tenant/SĐT/purpose/hồ sơ/issuer đã kiểm scope, cấp lại vô hiệu proof cũ; đăng ký liên kết đúng hồ sơ cấp mã (A1), dữ liệu da vẫn cần đồng ý. Audit cấp mã/thu hồi chỉ id/trạng thái, không mã/QR/ticket/secret trong log/history/audit/echo/outbox. V1 không nút gỡ liên kết; sai liên kết cần hỗ trợ kỹ thuật.
4. [Xem mã] chỉ hiện với Chủ sở hữu/Quản lý (`customer.portal_code_view`); bấm mới gọi server, hiện 6 số + [Sao chép mã] [Ẩn mã], tự ẩn sau 30 giây; mỗi lần xem ghi audit `portal.code_revealed`. Đóng hộp thoại là quên mã. Mã quầy sống 15 phút, không gửi cho khách. Nguồn: Q-88.

## 2b. Hộp chat › "Gửi mã app khách" (S24-03b)

```
 Panel "Thông tin khách" (390 px: nằm trong hộp thoại "Thông tin khách")
┌──────────────────────────────────────────┐
│ Nguyễn Thu Hà · 09xx xxx 123             │
│ [Gửi link đặt lịch] [Gửi mã app khách]   │
└──────────────────────────────────────────┘

 Hộp xác nhận (tiêu đề thật: "Gửi mã app khách?")
┌──────────────────────────────────────────┐
│ Gửi mã app khách?                        │
│ Hệ thống gửi mã qua Zalo cho Nguyễn Thu  │
│ Hà. Bạn không thấy mã.                   │
│                         [Hủy] [Gửi mã]   │
└──────────────────────────────────────────┘

 Kết quả (một trong ba)
┌─ sent ───────────────────────────────────┐
│ Đã gửi mã                                │
│ XXXXXX · Hạn 5 phút, hết hạn lúc 09:05   │
│ [Xem mã] (chỉ Chủ sở hữu/Quản lý)        │
│ 482913 [Sao chép mã] [Ẩn mã]             │
├─ unknown ────────────────────────────────┤
│ Chưa chắc đã gửi. Hãy hỏi khách hoặc nhờ │
│ Quản lý xem mã. (không thử lại)          │
│ XXXXXX · Hạn 5 phút, hết hạn lúc 09:05   │
│ [Xem mã] (chỉ Chủ sở hữu/Quản lý)        │
├─ not_sent ───────────────────────────────┤
│ Chưa gửi được, thử lại                   │
│ [Thử lại] [Hủy]                          │
└──────────────────────────────────────────┘

 Khách chưa có SĐT
┌──────────────────────────────────────────┐
│ SĐT do khách khai, chưa xác minh         │
│ [ 09__ ___ ___ ]            [Lưu SĐT]    │
│ Thiếu quyền sửa khách: "Hãy nhờ người có │
│ quyền sửa khách thêm SĐT."               │
└──────────────────────────────────────────┘
```

1. Nút cần `chat.send` + `customer.portal_invite`; Lưu SĐT cần `customer.edit`.
2. Mã chat hạn 5 phút, Sale không thấy mã; [Xem mã] như mục 4 của §2.
3. Gửi quá nhiều (429): "Gửi mã quá nhiều lần. Thử lại sau N giây."
4. Dòng trong hội thoại hiện `…là ******` (server che, `PORTAL_CODE_MASK`).
5. Nhánh `not_sent` ẩn `XXXXXX`, hạn và [Xem mã]: chủ dự án chọn phương án an toàn vì S24-03a đã vô hiệu mã vừa tạo. Chỉ `sent`/`unknown` hiện `XXXXXX` + hạn; [Xem mã] chỉ cho Chủ sở hữu/Quản lý.

## 3. Hồ sơ khách › thẻ "Liệu trình" (gói, U11)

```
┌─ Thẻ: Tổng quan | Lịch sử | Hội thoại | Lịch hẹn | [Liệu trình] | Da & sức khỏe ─────┐
│ [1] [+ Tạo gói]                                    Lọc: (Đang dùng)(Đã xong)(Tất cả) │
│ ┌ Trị nám Melasma 10 buổi ──────────── Đang dùng · [2] Sắp hết ┐                    │
│ │ Chăm sóc da 4/6 · Điều trị nám 2/4  → tổng còn 6/10 buổi       │                    │
│ │ ██████████░░░░░░░░░░  6/10 · Hạn 31/03/2027 · Mọi cơ sở       │                    │
│ │ Giá tham khảo 18.500.000₫ · Tạo bởi Lan, 28/08/2026           │                    │
│ │ [3] Lượt dùng: 16/09 Điều trị (lịch #…) · 09/12 Chăm sóc · …   │                    │
│ │ [Trừ 1 buổi] [Hoàn 1 buổi] [Sửa] [Hủy gói]                    │                    │
│ └───────────────────────────────────────────────────────────────┘                    │
└──────────────────────────────────────────────────────────────────────────────────────┘

 Hộp thoại "Tạo gói liệu trình"
┌──────────────────────────────────────────┐
│ Chọn gói mẫu [Trị nám 10 buổi ▾] (tùy)   │
│ Tiêu đề       [Trị nám Melasma 10 buổi]  │
│ Dịch vụ trong gói (tối đa 5):            │
│  1 [Chăm sóc da ▾]        Số buổi [6]     │
│  2 [Điều trị nám ▾]       Số buổi [4]     │
│  [＋ Thêm dịch vụ]                        │
│ Hạn dùng       [31/03/2027] (tùy chọn)    │
│ Cơ sở          [Mọi cơ sở ▾]              │
│ Giá tham khảo  [18.500.000] ₫ (chỉ hiện)  │
│ Ghi chú nội bộ [                     ]    │
│ Không thu tiền trong hệ thống.            │
│                     [Hủy]  [Tạo gói]      │
└──────────────────────────────────────────┘
```

1. Nút cần `customer.package` phủ khách; xem thẻ cần `customer.view`.
2. "Sắp hết": chỉ khi **tổng còn lại của gói ≤ 1 buổi** (A5, G2); "Hết hạn" khi quá `expires_on`. Lượt append-only, completion tự trừ idempotent theo đúng dòng dịch vụ, không thu tiền.
3. Lịch sử lượt: ngày, loại (Tự động/Trừ tay/Hoàn), lịch hẹn liên kết, dòng dịch vụ, người, lý do. "Trừ 1 buổi" chọn dòng dịch vụ; "Hoàn 1 buổi" đảo đúng lượt của đúng dòng; cả hai bắt buộc lý do. "Sửa" không đổi dịch vụ/số buổi từng dòng khi đã có lượt (409 `PACKAGE_IN_USE`). Thẻ Tổng quan của hồ sơ (demo "Liệu trình đang sử dụng · Gói 10 buổi · đã dùng 7/10") lấy từ đây.
4. "Chọn gói mẫu" (US-KH-21): chép tiêu đề, giá tham khảo và các dòng từ catalog, chỉnh số buổi trước khi lưu (custom 4+6, G1); bỏ chọn để nhập tay 1–5 dòng (G5).

## 4. Hồ sơ khách › "Da & sức khỏe": chỉ số buổi và "Chỉ nội bộ" (U10)

```
┌─ Buổi 18/11/2026 · Điện di & Dưỡng sáng (lịch #…) ────────────────────────────────┐
│ [1] Điểm sức khỏe da [76] /100   Mức sắc tố ( )Thấp (•)TB ( )Cao     [Lưu chỉ số] │
│ Ảnh: ▢ Trước  ▢ Sau   [2] [✓ Khách xem được] / [Chỉ nội bộ]          [+ Ảnh]     │
│ Ghi chú buổi: "Tông da đều hơn…"  [✓ Khách xem được]                             │
│ Ghi chú bác sỹ: "…"               [Chỉ nội bộ]                                   │
│ [3] Khách: Đã đồng ý xem trong app (05/12/2026)                                  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

1. Cần `customer.clinical.note` phủ khách; chỉ cho lịch hẹn của khách này; số 0–100, mức `low|medium|high`.
2. Công tắc từng ghi chú/ảnh; mặc định mục mới theo cài đặt toàn spa của Chủ sở hữu (Cài đặt › App khách hàng, A3), dữ liệu có trước ẩn, `internal` không trả khách. Ảnh mới chọn "Buổi (lịch hẹn)".
3. Consent app chỉ đọc, khách tự đồng ý/rút; linked ownership + cả `clinical_data`/`portal_clinical_view` mới xem được, audit mỗi view/ảnh ký ≤ 300s, no-store. Nhân viên ghi cần consent lưu và scope clinical hiện có.

## 5. Lịch hẹn: giao nhận và liên hệ lại (U13)

```
┌ Lịch hẹn · Nguyễn Thu Hà · Cơ sở Quận 1 ──────────────────────────────┐
│ [1] Đã xác nhận · 12/12 14:30 · Zalo: Chưa báo khách                 │
│ [2] Sender: account đã chọn · Rớt phiên / hết quota / gửi lỗi        │
│ [3] [Gọi khách] [Mở hội thoại Zalo hiện có]                          │
└─────────────────────────────────────────────────────────────────────┘
```

1. Xem theo quyền/scope lịch hiện có; app khách vẫn thấy trạng thái lịch. Queued không phải đã báo; push thành công không xóa "Chưa báo khách" của Zalo.
2. Sender Owner chọn chỉ gửi mã (thông báo lịch theo A15); lookup ≤ 30/giờ/account, mọi gửi queue per-account dưới chat tay. Mã/ticket không vào lịch sử/preview/echo/outbox. Không hộp chat/kênh App.
3. Phục hồi qua liên hệ thật, không báo thành công giả; nút/SĐT che theo quyền hiện có, mở hội thoại cần quyền chat phủ khách. Push chỉ đúng chủ lịch, kiểm phiên/ownership lúc gửi/mở, audience riêng staff, riêng tư màn khóa, không campaign.

**Trạng thái:** tải → skeleton; catalog/account trống → empty + hướng dẫn Owner, không sender giả; offline/lỗi lưu → Thử lại, không queue ghi; unavailable → app chưa mở; thiếu quyền → 403, ngoài khách/cơ sở/tenant → 404, phiên staff hết hạn → đăng nhập. Ma trận test tương lai ở KH-customer-app.md; S14-03 tích hợp, S14-04 device UAT, chưa yêu cầu runtime test/ảnh chụp cho Markdown này.
