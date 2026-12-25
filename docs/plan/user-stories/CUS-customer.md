# CUS — Hồ sơ khách hàng

Brief: §7 (CRM), §5 (quyền hồ sơ khách), §12 (Khách hàng), §13 (dữ liệu cá nhân) · Phase: 1 · Sprint: S3 (hồ sơ, identities, gộp trùng, timeline, che SĐT, da/sức khỏe + đồng ý); S6 (segment, `opt_outs`); S7 (US-CUS-12…14: import Excel, export, campaign đã nhận trên timeline); S15 (US-CUS-15…17); S19–S20 (US-CUS-18…20: đơn dịch vụ, thu chi, công nợ, [T1–T5](../decisions/2026-12-16-customer-orders-payments.md)) · Trạng thái: nháp · Cập nhật: 2026-12-16

Quy ước chung: khách thuộc **tenant**, một hồ sơ duy nhất trong tenant (`customers` 1–n `customer_identities`). Quyền theo `permissions.md` §2: `customer.view`, `customer.edit` (`assigned`/`branch`/`all`), `customer.phone.full`, `customer.clinical.view`, `customer.clinical.note` (quyền nhạy cảm, tách riêng), `customer.export` (S7). Phạm vi `branch` theo **cơ sở chính** (`customers.primary_branch_id`); `assigned` theo người phụ trách (`customer_assignees`, `permissions.md` §7.1 mục 1) (tới S15-06/S15-07, xem US-CUS-15). Ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi (bất biến 2). Zalo `uid` luôn lưu kèm `channel_account_id` và không bao giờ so khớp giữa hai tài khoản; khách giữa hai tài khoản chỉ khớp theo `globalId` trong cùng tenant (bất biến 5; Q-07 đã kiểm 07/12/2026, A17, S15-14): hồ sơ tạm sạch tự gộp, còn lại ghi xung đột, không gộp ngầm. SĐT lưu E.164 + blind index, hiển thị dạng che `09xx xxx 123` khi thiếu `customer.phone.full` (bất biến 7). Không log SĐT đầy đủ, tên khách, dữ liệu da/sức khỏe. Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`. Đã có từ S2: khách tối thiểu tạo từ Zalo (`display_name`, cơ sở chính, identity `zalo_uid`), hàm che SĐT dùng chung (`maskPhone`, `maskPhonesInText`), mã audit `customer.clinical_viewed`, `customer.phone_viewed` (tới S15-06/S15-07, xem US-CUS-15).

Tới S15-06 quy tắc 'cơ sở chính' còn hiệu lực; sau S15 khách thuộc toàn spa, không cơ sở chính (A7, ADR 0003, US-CUS-15).

## US-CUS-01: Danh sách và tìm khách theo quyền

**Là** Sale, Quản lý hoặc Chủ sở hữu, **tôi muốn** xem danh sách khách trong phạm vi của mình và tìm theo tên hoặc SĐT, **để** mở nhanh hồ sơ khách.

**Tiêu chí nghiệm thu**
- [ ] Phân trang cursor 30 dòng; mỗi dòng: tên, SĐT (che theo quyền), nhãn, cơ sở chính, nguồn, ngày tạo, người phụ trách `sale` (tới S15-06/S15-07, xem US-CUS-15).
- [ ] Phạm vi `customer.view`: `all` mọi khách; `branch` khách có cơ sở chính trong cơ sở được gán; `assigned` khách mình phụ trách (tới S15-06/S15-07, xem US-CUS-15). Tổng và bộ đếm chỉ trong phạm vi (4 ca, `permissions.md` §8).
- [ ] Tìm theo tên (không phân biệt dấu/hoa thường, tối thiểu 2 ký tự) và theo SĐT **đầy đủ** (chuẩn hóa về E.164, tra bằng blind index; không có tìm theo một phần SĐT, để không dò được SĐT khi bị che).
- [ ] Lọc theo nhãn, nguồn, cơ sở chính, người phụ trách, hạng, giai đoạn; bộ chọn cơ sở chỉ là bộ lọc (tới S15-06/S15-07, xem US-CUS-15).
- [ ] Khách đã bị gộp vào khách khác không hiện trong danh sách.
- [ ] p95 < 300 ms với 100.000 khách dữ liệu thử (`EXPLAIN` dùng index).

**Ghi chú:** quyền `customer.view`. Xuất danh sách (`customer.export`) là S7.
**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-02: Xem hồ sơ khách

**Là** nhân viên có `customer.view`, **tôi muốn** mở hồ sơ một khách với thông tin cơ bản, phụ trách, phân loại, **để** hiểu khách trước khi tư vấn.

**Tiêu chí nghiệm thu**
- [ ] Hồ sơ gồm: **Cơ bản** (họ tên, SĐT, tên Zalo theo từng tài khoản, ngày sinh, giới tính, địa chỉ, nguồn khách); **Phụ trách** (cơ sở chính, Sale phụ trách, KTV/bác sỹ quen); **Phân loại** (nhãn, hạng: mới / thân thiết / VIP, giai đoạn: tư vấn / đã đặt / đang liệu trình / ngủ đông); **Tuỳ biến** (trường tự định nghĩa của tenant); ghi chú khách (tới S15-06/S15-07, xem US-CUS-15).
- [ ] SĐT che khi thiếu `customer.phone.full` (cả trong tên hiển thị nếu tên là SĐT).
- [ ] Mục "Định danh": từng identity Zalo kèm tên tài khoản Zalo của cơ sở nhận tin; SĐT.
- [ ] Mục "Hội thoại": các hội thoại 1–1 của khách mà user xem được (theo `chat.view`), nút mở hộp chat; hội thoại ngoài phạm vi chat không hiện.
- [ ] Mở hồ sơ **không** tải dữ liệu da/sức khỏe (chỉ khi mở thẻ riêng, US-CUS-09).
- [ ] Khách đã gộp: mở id cũ → chuyển tới hồ sơ được giữ lại (nếu trong phạm vi), không thì 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-03: Sửa hồ sơ, nhãn, trường tuỳ biến và thêm khách thủ công

**Là** Sale (khách được chỉ định) hoặc Quản lý, **tôi muốn** cập nhật thông tin khách và thêm khách gặp tại spa, **để** hồ sơ luôn đúng.

**Tiêu chí nghiệm thu**
- [ ] Sửa cần `customer.edit` trong phạm vi; Bác sỹ (không có `customer.edit`) → 403 khi sửa thông tin cơ bản (vẫn ghi chú chuyên môn ở US-CUS-10).
- [ ] Sửa dùng khóa lạc quan theo `version`; xung đột → 409 `VERSION_CONFLICT`, giao diện tải lại.
- [ ] Nhãn: tenant tự đặt danh mục nhãn (tối đa 100), khách có nhiều nhãn; hạng và giai đoạn chọn từ danh sách cố định của brief §7.
- [ ] Trường tuỳ biến: Chủ sở hữu (`tenant.settings`) định nghĩa (tên, kiểu: chữ / số / ngày / chọn một; tối đa 30 trường); giá trị lưu JSONB, kiểm theo định nghĩa ở server.
- [ ] Thêm khách thủ công (`source = manual`): họ tên bắt buộc, SĐT tuỳ chọn; SĐT đã thuộc khách khác trong tenant → 409 `PHONE_EXISTS` kèm gợi ý mở hồ sơ đó (chỉ khi user xem được hồ sơ đó, không thì chỉ báo "SĐT đã có trong hệ thống"). Sale thêm khách thì tự là người phụ trách `sale`.
- [ ] Không có chức năng nhập danh sách số lạ ở S3 (import Excel là S7, chỉ cho khách thật của spa; bất biến 6).
- [ ] Không ghi giá trị trường cá nhân vào audit (chỉ tên trường đổi).

**Ghi chú:** brief §5 "Hồ sơ khách hàng": Chủ sở hữu sửa tất cả, Quản lý sửa, Bác sỹ xem + ghi chú chuyên môn, Sale xem + sửa khách được chỉ định, KTV xem khách được chỉ định + ghi chú buổi làm.
**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-04: Che SĐT và xem SĐT đầy đủ có ghi log

**Là** Quản lý (có `customer.phone.full`), **tôi muốn** bấm xem SĐT đầy đủ của khách khi cần gọi, **để** liên hệ khách mà nhân viên khác không thấy số.

**Tiêu chí nghiệm thu**
- [ ] Mọi API trả SĐT (hồ sơ, danh sách, hộp chat, timeline, realtime, push) che dạng `09xx xxx 123` khi user thiếu `customer.phone.full` trong phạm vi khách đó; SĐT đầy đủ không bao giờ có trong phản hồi của user thiếu quyền (test cả ở tên hiển thị và nội dung tin bằng `maskPhonesInText`).
- [ ] Người có quyền: SĐT mặc định vẫn che, bấm "Xem SĐT đầy đủ" mới gọi API trả số và ghi audit `customer.phone_viewed` cùng transaction.
- [ ] Sale/KTV mặc định không có quyền này (`permissions.md` §2); custom role cấp được theo quy tắc chống leo thang.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CUS-05: Định danh khách (SĐT, Zalo ID theo tài khoản)

**Là** Sale, **tôi muốn** gắn SĐT khách cung cấp vào hồ sơ khách đang chat qua Zalo, **để** nhận ra khách khi khách đặt lịch hoặc nhắn cơ sở khác.

**Tiêu chí nghiệm thu**
- [ ] Thêm/đổi/gỡ SĐT (cần `customer.edit`): chuẩn hóa E.164 (số Việt Nam 10 chữ số → `+84…`), unique theo tenant qua blind index; trùng khách khác → 409 `PHONE_EXISTS` + gợi ý gộp (US-CUS-06).
- [ ] Identity Zalo chỉ do hệ thống tạo từ tin nhận được, luôn kèm `channel_account_id`; nhân viên không gõ tay Zalo ID.
- [ ] Khách đổi tên Zalo → tên Zalo của identity đó cập nhật khi tin mới tới (tên hiển thị của hồ sơ không bị ghi đè nếu nhân viên đã sửa).
- [ ] Hai identity Zalo ở **hai tài khoản** khác nhau không bao giờ tự gộp vào một khách (Q-07, bất biến 5).
- [ ] Đổi/gỡ SĐT ghi audit `customer.identity_changed` (loại, id; không giá trị).

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-06: Gộp hồ sơ trùng

**Là** Quản lý, **tôi muốn** gộp hai hồ sơ là cùng một người, **để** chăm sóc liền mạch, không mất lịch sử.

**Tiêu chí nghiệm thu**
- [ ] Hệ thống gợi ý trùng khi hai hồ sơ có cùng SĐT (lúc nhập SĐT trùng) và hiện danh sách "Có thể trùng" trong phạm vi user; không tự gộp.
- [ ] Gộp thủ công: chọn hồ sơ giữ lại; cần `customer.edit` phủ **cả hai** hồ sơ; một trong hai ngoài phạm vi → 404.
- [ ] Một transaction: chuyển identities, hội thoại, người phụ trách (hợp, không trùng), ghi chú, nhãn, đồng ý, dữ liệu da/sức khỏe sang hồ sơ giữ lại; hồ sơ kia đánh dấu `merged_into_id`, không xóa; audit `customer.merged` (hai id, actor).
- [ ] Không gộp hai khách chỉ vì trùng Zalo ID ở hai tài khoản (Q-07); gộp theo SĐT do nhân viên xác nhận vẫn được.
- [ ] Hai Quản lý gộp cùng lúc chồng chéo → một thành công, một nhận 409 (khóa dòng theo thứ tự id).
- [ ] Sau gộp, quyền `assigned` tính theo người phụ trách của hồ sơ giữ lại; realtime cập nhật hộp chat.

**Ghi chú:** brief §7 "gộp trùng theo số điện thoại / Zalo ID". Gộp theo Zalo ID chỉ xảy ra trong cùng một tài khoản (đã đúng từ S2 bằng unique). Điểm cần chủ dự án xác nhận ghi ở `tasks/S3.md` (ai được gộp, không hoàn tác).
**Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-07: Timeline hợp nhất

**Là** Sale, **tôi muốn** xem một dòng thời gian gồm tin nhắn, ghi chú, thay đổi người phụ trách, đổi trạng thái của khách, **để** nắm toàn bộ hành trình.

**Tiêu chí nghiệm thu**
- [ ] Mục timeline: hội thoại (mỗi ngày có tin: số tin, tin đầu/cuối, link mở hộp chat; chỉ hội thoại user xem được), ghi chú nội bộ, ghi chú khách, thêm/gỡ người phụ trách, đổi nhãn/hạng/giai đoạn, gộp hồ sơ, ghi nhận/rút đồng ý; S4 thêm lịch hẹn qua cùng giao diện nguồn mục (không sửa lõi timeline).
- [ ] Cursor theo thời gian giảm dần, 30 mục/lần; lọc theo loại mục.
- [ ] Mỗi loại mục lọc theo quyền riêng: tin/ghi chú hội thoại theo `chat.view`; mục da/sức khỏe **chỉ** hiện tiêu đề "Cập nhật hồ sơ da" cho người có `customer.clinical.view`, không nội dung, không ghi log xem (log khi mở thẻ da).
- [ ] SĐT trong nội dung mục che theo quyền.

**Ưu tiên:** Should · **Ước lượng:** M

## US-CUS-08: Ghi nhận đồng ý xử lý dữ liệu da/sức khỏe

**Là** KTV hoặc Bác sỹ, **tôi muốn** ghi lại việc khách đồng ý (hoặc rút đồng ý) cho spa lưu dữ liệu da/sức khỏe, **để** spa đúng Luật BVDLCN 2025 và Nghị định 356/2025.

**Tiêu chí nghiệm thu**
- [ ] Ghi nhận đồng ý cần `customer.clinical.note` trong phạm vi; lưu loại đồng ý (`clinical_data`), phiên bản văn bản, người ghi, thời điểm, cách thu (theo Q-28); append-only (không sửa, không xóa).
- [ ] Rút đồng ý tạo bản ghi mới; trạng thái hiệu lực = bản ghi mới nhất; xử lý dữ liệu cũ khi rút theo Q-28.
- [ ] Ghi nhận/rút ghi audit `customer.consent_changed` cùng transaction (loại, trạng thái, phiên bản; không nội dung).
- [ ] Chưa có đồng ý hiệu lực → thẻ da/sức khỏe báo "Khách chưa đồng ý xử lý dữ liệu sức khỏe" và API da/sức khỏe từ chối xem lẫn ghi (409 `CONSENT_REQUIRED`) theo đề xuất Q-28.

**Ghi chú:** **phụ thuộc Q-28** (cách thu, văn bản, xử lý khi rút). Lựa chọn "không nhận tin marketing" (`opt_outs`) là S6 (CMP), không làm ở đây.
**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-09: Xem dữ liệu da/sức khỏe có ghi log mỗi lần xem

**Là** Bác sỹ, **tôi muốn** xem tình trạng da, dị ứng, chống chỉ định, ghi chú bác sỹ và ảnh trước/sau của khách, **để** tư vấn an toàn.

**Tiêu chí nghiệm thu**
- [ ] Cần `customer.clinical.view` trong phạm vi (template: Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ `all`, KTV `assigned`, Sale không có); thiếu → 403; ngoài phạm vi → 404.
- [ ] **Mỗi lần** API trả dữ liệu da/sức khỏe ghi audit `customer.clinical_viewed` (các mục đã xem, không nội dung) **cùng transaction** với lần đọc; ghi audit lỗi → không trả dữ liệu (test).
- [ ] Dữ liệu da/sức khỏe không có trong danh sách khách, panel hộp chat, timeline, realtime, push, log ứng dụng (test quét log).
- [ ] Ảnh trước/sau chỉ qua URL ký sẵn ≤ 5 phút, key `tenants/<tenant_id>/clinical/…`; không có thumbnail công khai; mỗi lần cấp URL tính là một lần xem.
- [ ] Phản hồi có `Cache-Control: no-store`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-10: Ghi chú chuyên môn, ghi chú buổi làm và ảnh trước/sau

**Là** Bác sỹ hoặc KTV, **tôi muốn** ghi đánh giá da, ghi chú buổi làm và tải ảnh trước/sau, **để** theo dõi tiến triển liệu trình.

**Tiêu chí nghiệm thu**
- [ ] Cần `customer.clinical.note` trong phạm vi (KTV `assigned`: chỉ khách được chỉ định); có đồng ý hiệu lực (US-CUS-08).
- [ ] Hồ sơ da (tình trạng da, dị ứng, chống chỉ định) sửa theo `version`; ghi chú bác sỹ / ghi chú buổi làm là bản ghi append-only có tác giả, thời điểm.
- [ ] Ảnh: JPEG/PNG/HEIC ≤ 15 MB, kiểm loại theo nội dung, bỏ EXIF (vị trí) trước khi lưu; tối đa 50 ảnh mỗi khách; xóa ảnh cần cùng quyền và ghi audit.
- [ ] Ghi audit `customer.clinical_changed` (mục, id; không nội dung) cùng transaction.

**Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-11: Khách tạo tự động từ Zalo vẫn đúng quy tắc

**Là** Quản lý, **tôi muốn** khách nhắn Zalo lần đầu có hồ sơ ngay với nguồn "Zalo" và cơ sở chính là cơ sở nhận tin, **để** không phải nhập tay (tới S15-06/S15-07, xem US-CUS-15).

**Tiêu chí nghiệm thu**
- [ ] Giữ hành vi S2 (một khách cho mỗi Zalo ID mới trong một tài khoản); hồ sơ tạo tự động có hạng "mới", giai đoạn "tư vấn", không nhãn.
- [ ] Không tạo hồ sơ cho thành viên nhóm Zalo (Q-22 (b)).
- [ ] Không gộp tự động với khách có cùng tên.

**Ưu tiên:** Must · **Ước lượng:** S

## US-CUS-12: Import khách từ Excel

**Là** Chủ sở hữu, **tôi muốn** nhập danh sách khách hiện có của spa từ file Excel, **để** không phải gõ lại hồ sơ khi bắt đầu dùng hệ thống (brief §7).

**Tiêu chí nghiệm thu**
- [ ] Quyền theo Q-66 (4) (đề xuất: quyền mới nhạy cảm `customer.import`, mặc định chỉ Chủ sở hữu `all`, Quản lý có thể được cấp `branch` theo chống leo thang); thiếu → 403. Cơ sở chính của mọi dòng phải trong phạm vi người nhập (cơ sở ngoài phạm vi → dòng lỗi, không lộ cơ sở có tồn tại hay không) (tới S15-06/S15-07, xem US-CUS-15).
- [ ] File `.xlsx` (theo Q-66 (1): ≤ 5 MB, ≤ 5.000 dòng, một sheet, dòng tiêu đề theo mẫu tải về); kiểm loại theo nội dung, từ chối macro (`.xlsm`), file mã hóa, công thức; ô bắt đầu bằng `=`, `+`, `-`, `@`, tab, CR được đọc là **chữ**, không bao giờ tính. Giải nén có giới hạn (chống zip bomb, ≤ 50 MB sau giải nén).
- [ ] Cột nhận: họ tên (bắt buộc), SĐT, ngày sinh, giới tính, nhãn (đã có trong danh mục), cơ sở chính (cột "nguồn gốc ghi chú" **không nhận ở bản đầu**: chủ dự án chốt 28/11/2026, thêm sau bằng PR riêng nếu spa cần); **không** có cột Zalo ID, dữ liệu da/sức khỏe, đồng ý, opt-out hay người phụ trách (tới S15-06/S15-07, xem US-CUS-15). SĐT chuẩn hóa E.164 + blind index như US-CUS-05; sai → dòng lỗi.
- [ ] Hai bước: **xem trước** (số dòng hợp lệ, trùng, lỗi theo mã + số dòng; SĐT trong báo cáo luôn che) rồi **xác nhận**; nhập chạy nền theo lô, idempotent theo mã lần nhập (chạy lại không tạo hồ sơ trùng), một lần nhập đang chạy mỗi tenant.
- [ ] Trùng theo Q-66 (2) (đề xuất: SĐT đã thuộc khách trong tenant → bỏ qua dòng, không ghi đè, không gộp; trùng trong cùng file → giữ dòng đầu); không gộp theo tên; báo cáo kết quả không lộ hồ sơ ngoài phạm vi người nhập ("SĐT đã có trong hệ thống").
- [ ] Khách nhập có `source = 'import'` (giá trị mới; hiện `CUSTOMER_SOURCES` chỉ `zalo`, `manual`, `booking`), hạng "mới", không có identity Zalo, không hội thoại. **Import không phải đường nhắn tin:** khách import không kích hoạt campaign "Khách mới", chỉ nhận campaign khi đã có hội thoại 1–1 trên tài khoản gửi (US-CMP-09 `no_thread`), không bao giờ được tra `findUser`/gửi lời mời kết bạn hàng loạt (Q-50, Q-66 (3)); test hợp đồng: không route nào nhận mã lần nhập làm đối tượng gửi.
- [ ] Hạn mức: ≤ 3 lần nhập/ngày/tenant; **tạm thời không giới hạn tổng số khách theo gói** (chủ dự án chốt 28/11/2026; thêm trần theo gói sau, chỉ siết).
- [ ] Audit `customer.imported` (mã lần nhập, số dòng theo kết quả; không tên, SĐT); file gốc lưu `tenants/<tenant_id>/imports/…`, xóa sau 7 ngày; log không chứa nội dung ô.

- [ ] **Ghép với khách có sẵn** (chủ dự án chốt 24/12/2026, [thiết kế](../customer-import-match-spec.md)): ghép theo SĐT, mã KH hoặc tên duy nhất của khách chưa có mã; chỉ điền ô trống, không ghi đè, không tạo khách mới, không tra Zalo; trả hai danh sách đã ghép và chưa ghép kèm lý do, tải được `.xlsx`; audit `customer.match_imported`, `customer.import_downloaded`.

**Ghi chú:** đồng ý xử lý dữ liệu da/sức khỏe (Q-28) và opt-out không nhập từ file; nhân viên ghi trên hồ sơ. **Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-13: Xuất danh sách khách

**Là** Chủ sở hữu, **tôi muốn** xuất danh sách khách theo bộ lọc ra file, **để** lưu trữ hoặc làm việc ngoài hệ thống, và chỉ người được cấp quyền mới làm được (brief §5 mục 4, §7).

**Tiêu chí nghiệm thu**
- [ ] Cần `customer.export` (quyền nhạy cảm đã có trong danh mục, phạm vi `branch`/`all`; mặc định chỉ Chủ sở hữu `all`, tắt cho Quản lý/Sale/KTV/Bác sỹ); thiếu → 403; nút "Xuất" không hiện cho người không có quyền.
- [ ] Phạm vi dòng = **giao** của phạm vi `customer.view` và `customer.export` (theo cơ sở chính); bộ lọc như US-CUS-01; khách đã gộp không xuất (tới S15-06/S15-07, xem US-CUS-15). Test 4 ca (`permissions.md` §8) + tenant khác.
- [ ] Định dạng theo Q-67 (1) (đề xuất `.xlsx`; demo "Xuất CSV" đổi theo lựa chọn); cột: họ tên, SĐT, cơ sở chính, nhãn, hạng, giai đoạn, nguồn, ngày tạo, người phụ trách (tới S15-06/S15-07, xem US-CUS-15). **Không bao giờ** có dữ liệu da/sức khỏe, nội dung tin, Zalo ID, ghi chú.
- [ ] SĐT theo Q-67 (2) (đề xuất: luôn che `09xx xxx 123` trong file ở S7, kể cả người có `customer.phone.full`); audit ghi `fullPhone` đúng giá trị thực.
- [ ] Chống công thức độc: mọi ô chữ ghi kiểu **text**; giá trị bắt đầu bằng `=`, `+`, `-`, `@`, tab, CR được thêm `'` (CSV) hoặc lưu text (xlsx); test với tên khách `=HYPERLINK(...)`.
- [ ] Giới hạn: ≤ 20.000 dòng/lần, ≤ 5 lần/ngày/người (Q-67 (3)); tạo nền, file ở `tenants/<tenant_id>/exports/…`, tải bằng URL ký ≤ 5 phút chỉ cấp cho người xuất, xóa sau 24 giờ; `Cache-Control: no-store`.
- [ ] Audit `customer.exported` (đã có trong `audit-entry.ts`: `format`, `rowCount`, `branchIds`, `fields`, `fullPhone`) **cùng transaction** với lúc tạo yêu cầu xuất; ghi audit lỗi → không tạo file.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-14: Campaign đã nhận trên hồ sơ và timeline

**Là** Sale, **tôi muốn** thấy khách đã nhận campaign nào và khi nào, **để** không nhắn trùng ý campaign (brief §7 "Lịch sử: … campaign đã nhận").

**Tiêu chí nghiệm thu**
- [ ] Nguồn mục timeline mới "Campaign" (qua giao diện nguồn mục của US-CUS-07, không sửa lõi): tên campaign, thời điểm gửi, trạng thái tin; chỉ tin `sent`/`failed`, không mục `skipped`.
- [ ] Hiện cho người có `customer.view` phủ khách; tên campaign chỉ khi người xem có `campaign.create`/`campaign.approve` phủ cơ sở campaign, không thì "Campaign"; nội dung tin chỉ theo `chat.view` (hộp chat).

**Ưu tiên:** Could · **Ước lượng:** S

## US-CUS-15: Khách chung toàn spa, không cơ sở chính (S15)

**Là** Chủ sở hữu, **tôi muốn** mỗi khách là một hồ sơ chung toàn spa, không gắn với cơ sở nào, **để** khách đi nhiều cơ sở vẫn được chăm sóc liền mạch.

**Tiêu chí nghiệm thu**
- [ ] Danh sách, hồ sơ, bộ lọc, nhập/xuất không còn trường "cơ sở chính" từ S15-06/S15-07 (M19).
- [ ] Quản lý thấy mọi khách của spa, gồm SĐT đầy đủ và dữ liệu da/sức khỏe (vẫn cần đồng ý và ghi audit mỗi lần xem); nhập/xuất khách vẫn tắt với Quản lý (A12; M6).
- [ ] Sale/KTV giữ phạm vi `assigned` (M6).
- [ ] Custom role có phạm vi `branch` thấy khách có lịch tại cơ sở hoặc có hội thoại trên Zalo thuộc danh sách của cơ sở (M6).
- [ ] Tạo khách không chọn cơ sở; người tạo không thấy khách toàn spa thì trở thành sale phụ trách của khách vừa tạo (M6).
- [ ] Báo cáo theo cơ sở tính theo nơi diễn ra lịch (`appointments.branch_id`) (M8).
- [ ] Khách của tenant khác → 404 cùng thân lỗi (bất biến 2).

**Ghi chú:** task S15-06, S15-07, S15-11; ADR 0003. Lệch brief §4, §5 (A7, A12). Wireframe `customer-profile.md` mục S15.
**Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-16: Một người nhắn hai Zalo ra một hồ sơ

**Là** Sale, **tôi muốn** một khách nhắn vào hai Zalo của spa vẫn chỉ có một hồ sơ, **để** thấy đủ lịch sử và không chăm sóc trùng.

**Tiêu chí nghiệm thu**
- [ ] Khách mới nhắn → tạo ngay hồ sơ tạm theo UID của tài khoản nhận; tin không chờ bước tra hồ sơ (M15; bất biến 4).
- [ ] Tra `globalId`/SĐT chạy sau, qua hàng bền, có hạn mức, không gọi cho mỗi tin (M14).
- [ ] Cùng `globalId` hoặc cùng SĐT Zalo trả về trong tenant → một hồ sơ, hai UID (mỗi UID kèm tài khoản), hai hội thoại (A17; M18).
- [ ] Hồ sơ tạm sạch tự gộp; hồ sơ đã có lịch, ghi chú, đồng ý, dữ liệu da, gói hoặc đã sửa tay thì không tự gộp (M15).
- [ ] Hai tin đồng thời vào hai Zalo của cùng một người không tạo hai hồ sơ (M17).
- [ ] Không gộp xuyên tenant, không gộp theo `uid` (A17; M13).
- [ ] Không hiện và không log `globalId` (M13; bất biến 7).
- [ ] Định danh chung không mở quyền nhắn trên Zalo khác: nhắn vẫn theo hội thoại và phạm vi chat (M4).

**Ghi chú:** task S15-09, S15-14; ADR 0003. Thay quy tắc "không gộp khách theo Zalo ID giữa hai tài khoản" (Q-07) bằng gộp theo `globalId` trong tenant (A17). **Trạng thái:** S15-14 đã làm nhánh `globalId`: ingest gắn UID mới vào chủ `globalId` có sẵn (tra trực tiếp), không có/lỗi thì tạo hồ sơ tạm + tra bền `pending`, sweep gộp hồ sơ tạm sạch; tự gộp theo SĐT chưa làm (vẫn ghi xung đột như S15-09).
**Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-17: Xung đột định danh

**Là** Quản lý, **tôi muốn** thấy khi hai hồ sơ có thể là cùng một người, **để** xử lý đúng thay vì hệ thống tự ghi đè hay gộp sai.

**Tiêu chí nghiệm thu**
- [ ] SĐT, UID hoặc `globalId` trỏ tới hai hồ sơ không phải hồ sơ tạm → ghi xung đột, không ghi đè, không gộp ngầm (M16, M18).
- [ ] Người có `customer.edit` phủ cả hai hồ sơ thấy nhãn "Có thể trùng" trên hồ sơ (M16).
- [ ] Có SĐT trùng → dùng màn gộp sẵn có (US-CUS-06); chỉ trùng `globalId` → hiện "Cần hỗ trợ kỹ thuật" (M16).
- [ ] App khách gặp hồ sơ đang tranh chấp → lỗi trung tính, không liên kết tài khoản (M16, M17).

**Ghi chú:** task S15-14; ADR 0003. Wireframe `customer-profile.md` mục S15. **Trạng thái:** S15-14 ghi xung đột `global_id` (UID mới trên tài khoản đã có UID khác của chủ `globalId`, hồ sơ tạm không sạch); nhân viên sửa hồ sơ thì hết tạm (`provisional = false`).
**Ưu tiên:** Should · **Ước lượng:** M

## US-CUS-18: Nhân viên bán đơn dịch vụ/gói và thu tiền

**Là** Sale/Quản lý có quyền, **tôi muốn** tạo đơn cho khách (dịch vụ lẻ hoặc gói liệu trình) và ghi thu tiền tại quầy, **để** có doanh thu thật và khớp sổ công nợ (T1–T5).

**Tiêu chí nghiệm thu**
- [ ] Tạo đơn: chọn khách, cơ sở, 1–20 dòng "dịch vụ (giá đề xuất từ danh mục, chỉnh được)" hoặc "gói của khách (giá chép từ gói)"; đơn **bất biến sau khi tạo**; hủy đơn có lý do (giữ lịch sử dòng). Cần `customer.order` phủ khách. Khi hủy đơn có khoản thu gắn đơn chưa đảo, người có `customer.payment` chọn được hoàn tiền (mặc định bật) để tạo đảo thu trong cùng transaction; khoản thu trả chung không tự hoàn.
- [ ] Thu tiền: số tiền > 0, phương thức tiền mặt/chuyển khoản/thẻ, **gắn đơn hoặc trả chung trừ nợ**; đảo thu đúng một phiếu có lý do. Cần `customer.payment` phủ khách.
- [ ] Dùng số dư khách: khi khách còn khoản thu chưa gắn đơn/thu thừa (kể cả từ đơn cũ), hộp thoại thu tiền cho chọn **“Dùng số dư khách”** để trừ vào một đơn đang hiệu lực, tối đa phần còn nợ của đơn; ghi dòng `credit` (không thu thêm tiền mặt, không đổi doanh thu/công nợ tổng), đơn hiện “Đã thu đủ”. Hủy đơn giải phóng phần đã trừ; không đảo được khoản thu nếu số dư từ nó đang được dùng cho đơn khác.
- [ ] Công nợ hiển thị trên hồ sơ = tổng đơn `active` − net thu (kể cả trả chung), không cột tay; thu thừa hiện "khách dư".
- [ ] Đơn/thu ngoài phạm vi → 404; thiếu quyền → 403; tenant khác → 404. Audit `customer.order_created|cancelled|payment_recorded|payment_reversed`.
- [ ] Không thanh toán online, không bán sản phẩm quầy (T1); mua nhiều buổi trước = gói (S13, G1–G5).

**Ưu tiên:** Must · **Ước lượng:** L

## US-CUS-19: Danh sách khách đang nợ

**Là** Quản lý, **tôi muốn** xem khách nào đang nợ và nợ bao nhiêu, **để** tư vấn thu đúng người (T3).

**Tiêu chí nghiệm thu**
- [ ] Danh sách khách có nợ > 0 trong phạm vi `customer.view` (lọc cơ sở, sắp theo nợ giảm dần, cursor); tổng nợ cuối danh sách; bấm mở hồ sơ tab Đơn & thu.
- [ ] Nợ tính từ sổ (đơn active − net thu), hai khách cùng tên không gộp; khách ngoài phạm vi không đếm.
- [ ] **Không** tự nhắn nhắc nợ qua campaign/push; nhân viên tự chat tay (ngoài phạm vi tự động).

**Ưu tiên:** Should · **Ước lượng:** M

## US-CUS-20: Báo cáo doanh thu theo thu và công nợ cuối kỳ

**Là** Chủ sở hữu, **tôi muốn** báo cáo doanh thu theo kỳ/cơ sở/nhân viên thu và tổng công nợ cuối kỳ, **để** nắm tiền vào và nợ phải thu (T4).

**Tiêu chí nghiệm thu**
- [ ] `report.view` phủ cơ sở; doanh thu = sổ thu − đảo theo ngày VN trong khoảng (mặc định 7 ngày, tối đa 92); nhóm theo cơ sở thu và nhân viên thu; **không tên khách** trong bảng tổng hợp.
- [ ] Công nợ cuối kỳ: tổng nợ khách trong phạm vi (chỉ số); danh sách tên khách nằm ở màn CRM (US-CUS-19).
- [ ] Không ước tính theo giá dịch vụ của lịch hẹn (Q-30 (b) đã bị thay bằng sổ thu thật, T4); không báo cáo kho.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-21: Nhắn Zalo từ hồ sơ khách (S34)

**Là** Sale, **tôi muốn** mở hội thoại Zalo từ hồ sơ khách chưa từng chat, **để** chủ động liên hệ (W1–W2).

**Tiêu chí nghiệm thu**
- [ ] Hồ sơ khách có nút "Nhắn Zalo" khi có `chat.send` + `customer.view` phủ khách; chọn một tài khoản Zalo của spa mà tôi được gửi.
- [ ] Đã có hội thoại 1–1 trên tài khoản đó → mở hội thoại đó. Đã biết `zalo_uid` trên tài khoản đó → tạo hội thoại trống và mở, không tra SĐT. Chỉ có SĐT → bấm thì tra một lần trên đúng tài khoản, lưu định danh, mở hội thoại.
- [ ] Không tìm thấy / không cho tìm / hết lượt tra / tài khoản mất kết nối: báo đúng từng trường hợp, không tạo hội thoại.
- [ ] Người mở thành người phụ trách `sale` nếu chưa có; đã có người phụ trách khác mà tôi không được xem hội thoại thì bị từ chối **trước** khi tra, không chiếm quyền.
- [ ] Mở hội thoại không tự gửi tin; tin nhắn đi qua hàng đợi gửi.

**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-22: Tra SĐT trên Zalo ở trang Khách hàng (S34)

**Là** Sale, **tôi muốn** nhập SĐT chưa có trong CRM và tìm trên Zalo, **để** tạo khách và nhắn (W1–W2).

**Tiêu chí nghiệm thu**
- [ ] Tìm SĐT đầy đủ không thấy trong CRM → nút "Tìm trên Zalo"; chỉ tra khi bấm, không tra lúc đang gõ. SĐT đã có khách (kể cả ngoài phạm vi của tôi) không tạo hồ sơ thứ hai và không lộ thông tin khách ngoài phạm vi.
- [ ] Tìm thấy: hiện tên và ảnh Zalo (nếu lấy được) để xác nhận đúng người, rồi "Tạo khách và nhắn" (cần thêm `customer.edit`).
- [ ] `uid`/`globalId` không trả về client và không nhận từ client; kết quả tra giữ phía server, ngắn hạn, gắn với tenant, người tra và tài khoản. Không log SĐT đầy đủ.
- [ ] `globalId` đã thuộc khách khác trong spa → dùng hồ sơ đó theo quy tắc A17, không tạo trùng, không gộp ngầm.
- [ ] Mỗi lượt tra ghi audit (không kèm SĐT đầy đủ); 4 ca quyền.

**Ưu tiên:** Must · **Ước lượng:** M

## Ngoài phạm vi S3

- Import/export Excel (`customer.export`): S7 (US-CUS-12, -13). Segment động: S6. Danh sách không nhận (`opt_outs`): S6.
- Lịch sử lịch hẹn, dịch vụ/liệu trình đã làm, số buổi còn lại: S4–S5; campaign đã nhận: S7 (US-CUS-14).
- Quyền xóa dữ liệu khách theo yêu cầu (brief §13): chưa xếp sprint; cần cùng câu trả lời Q-28 (3).

## Ngoài phạm vi S7

- Import cập nhật/ghi đè hồ sơ có sẵn, import identity Zalo, đồng ý, opt-out, dữ liệu da/sức khỏe (Q-66).
- Xuất dữ liệu da/sức khỏe, xuất SĐT đầy đủ (Q-67), xuất danh sách người nhận campaign (Q-65).
- Xuất dữ liệu của một khách theo yêu cầu của chính khách (brief §13): đi cùng quyền xóa dữ liệu, chưa xếp sprint.

## Câu hỏi mở

- Q-07 (gộp theo Zalo ID giữa hai tài khoản), Q-27 (khách thuộc tenant khi mở nhiều cơ sở, hoãn), Q-28 (đồng ý xử lý dữ liệu da/sức khỏe) trong `open-questions.md`.
- Mới (S7, 26/11): Q-66 import (định dạng, trùng, khách import và campaign, quyền), Q-67 export (định dạng, SĐT trong file, giới hạn). **Chủ dự án chốt 26/11/2026: làm theo đề xuất.**
