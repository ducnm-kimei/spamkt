# CUS — Hồ sơ khách hàng

Brief: §7 (CRM), §5 (quyền hồ sơ khách), §12 (Khách hàng), §13 (dữ liệu cá nhân) · Phase: 1 · Sprint: S3 (hồ sơ, identities, gộp trùng, timeline, che SĐT, da/sức khỏe + đồng ý); S6 (segment, `opt_outs`); S7 (import/export Excel) · Trạng thái: nháp · Cập nhật: 2026-11-08

Quy ước chung: khách thuộc **tenant**, một hồ sơ duy nhất trong tenant (`customers` 1–n `customer_identities`). Quyền theo `permissions.md` §2: `customer.view`, `customer.edit` (`assigned`/`branch`/`all`), `customer.phone.full`, `customer.clinical.view`, `customer.clinical.note` (quyền nhạy cảm, tách riêng), `customer.export` (S7). Phạm vi `branch` theo **cơ sở chính** (`customers.primary_branch_id`); `assigned` theo người phụ trách (`customer_assignees`, `permissions.md` §7.1 mục 1). Ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi (bất biến 2). Zalo ID luôn kèm `channel_account_id`; **không gộp khách theo Zalo ID giữa hai tài khoản** khi Q-07 còn mở (bất biến 5). SĐT lưu E.164 + blind index, hiển thị dạng che `09xx xxx 123` khi thiếu `customer.phone.full` (bất biến 7). Không log SĐT đầy đủ, tên khách, dữ liệu da/sức khỏe. Lưu UTC, hiển thị `Asia/Ho_Chi_Minh`. Đã có từ S2: khách tối thiểu tạo từ Zalo (`display_name`, cơ sở chính, identity `zalo_uid`), hàm che SĐT dùng chung (`maskPhone`, `maskPhonesInText`), mã audit `customer.clinical_viewed`, `customer.phone_viewed`.

Giai đoạn này mọi gói `max_branches = 1` (Q-27 hoãn): quy tắc "cơ sở chính" giữ nguyên; khi mở nhiều cơ sở sẽ đổi theo Q-27.

## US-CUS-01: Danh sách và tìm khách theo quyền

**Là** Sale, Quản lý hoặc Chủ sở hữu, **tôi muốn** xem danh sách khách trong phạm vi của mình và tìm theo tên hoặc SĐT, **để** mở nhanh hồ sơ khách.

**Tiêu chí nghiệm thu**
- [ ] Phân trang cursor 30 dòng; mỗi dòng: tên, SĐT (che theo quyền), nhãn, cơ sở chính, nguồn, ngày tạo, người phụ trách `sale`.
- [ ] Phạm vi `customer.view`: `all` mọi khách; `branch` khách có cơ sở chính trong cơ sở được gán; `assigned` khách mình phụ trách. Tổng và bộ đếm chỉ trong phạm vi (4 ca, `permissions.md` §8).
- [ ] Tìm theo tên (không phân biệt dấu/hoa thường, tối thiểu 2 ký tự) và theo SĐT **đầy đủ** (chuẩn hóa về E.164, tra bằng blind index; không có tìm theo một phần SĐT, để không dò được SĐT khi bị che).
- [ ] Lọc theo nhãn, nguồn, cơ sở chính, người phụ trách, hạng, giai đoạn; bộ chọn cơ sở chỉ là bộ lọc.
- [ ] Khách đã bị gộp vào khách khác không hiện trong danh sách.
- [ ] p95 < 300 ms với 100.000 khách dữ liệu thử (`EXPLAIN` dùng index).

**Ghi chú:** quyền `customer.view`. Xuất danh sách (`customer.export`) là S7.
**Ưu tiên:** Must · **Ước lượng:** M

## US-CUS-02: Xem hồ sơ khách

**Là** nhân viên có `customer.view`, **tôi muốn** mở hồ sơ một khách với thông tin cơ bản, phụ trách, phân loại, **để** hiểu khách trước khi tư vấn.

**Tiêu chí nghiệm thu**
- [ ] Hồ sơ gồm: **Cơ bản** (họ tên, SĐT, tên Zalo theo từng tài khoản, ngày sinh, giới tính, địa chỉ, nguồn khách); **Phụ trách** (cơ sở chính, Sale phụ trách, KTV/bác sỹ quen); **Phân loại** (nhãn, hạng: mới / thân thiết / VIP, giai đoạn: tư vấn / đã đặt / đang liệu trình / ngủ đông); **Tuỳ biến** (trường tự định nghĩa của tenant); ghi chú khách.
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

**Là** Quản lý, **tôi muốn** khách nhắn Zalo lần đầu có hồ sơ ngay với nguồn "Zalo" và cơ sở chính là cơ sở nhận tin, **để** không phải nhập tay.

**Tiêu chí nghiệm thu**
- [ ] Giữ hành vi S2 (một khách cho mỗi Zalo ID mới trong một tài khoản); hồ sơ tạo tự động có hạng "mới", giai đoạn "tư vấn", không nhãn.
- [ ] Không tạo hồ sơ cho thành viên nhóm Zalo (Q-22 (b)).
- [ ] Không gộp tự động với khách có cùng tên.

**Ưu tiên:** Must · **Ước lượng:** S

## Ngoài phạm vi S3

- Import/export Excel (`customer.export`): S7. Segment động: S6. Danh sách không nhận (`opt_outs`): S6.
- Lịch sử lịch hẹn, dịch vụ/liệu trình đã làm, số buổi còn lại, campaign đã nhận: S4–S7 (timeline chừa nguồn mục).
- Quyền xóa dữ liệu khách theo yêu cầu (brief §13): chưa xếp sprint; cần cùng câu trả lời Q-28 (3).

## Câu hỏi mở

- Q-07 (gộp theo Zalo ID giữa hai tài khoản), Q-27 (khách thuộc tenant khi mở nhiều cơ sở, hoãn), Q-28 (đồng ý xử lý dữ liệu da/sức khỏe) trong `open-questions.md`.
