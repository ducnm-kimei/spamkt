# INV — Kho (S8: kho đầy đủ trừ bán hàng)

Brief: §11 (thực thể và điểm nối kho), §4 (kho gắn `branch_id`), §5 (quyền kho), §12, §13 · Quyết định phạm vi: `open-questions.md` Q-74 (chủ dự án 01/12/2026, thay brief §1/§11 ở điểm "Phase 1 chưa làm giao diện") · Sprint: S8 (US-INV-01…14) · Demo: `docs/design/demo/src/pages/Inventory.tsx` · Trạng thái: nháp · Cập nhật: 2026-12-01 (phạm vi đầy đủ theo Q-74)

Quy ước chung:
- S8 làm kho đầy đủ **trừ bán hàng** (Q-74 (b)): có giao diện "Sản phẩm & kho" theo demo `Inventory.tsx`, quy trình đơn đặt hàng, tự trừ vật tư khi lịch hoàn thành, cảnh báo + push. **Không** bán sản phẩm tại quầy, thu tiền, giá bán/giá vốn (Q-77 (a)), FIFO, gói liệu trình: phần "Bán sản phẩm" của demo không làm.
- **Tồn kho = tổng các phiếu nhập/xuất** (bất biến 9). Sổ kho `stock_movement` chỉ ghi thêm; bảng tồn `stock_balance` chỉ đổi theo sổ; không có API nhập thẳng số tồn.
- Tên bảng trong story theo brief §11 (số ít); tên bảng và cột thật chốt ở S8-01 (`erd.md`).
- Quyền: `inventory.view`, `inventory.consume` đã có trong danh mục; `inventory.manage` cho thao tác ghi theo đề xuất (a) của **Q-71**. Phạm vi API theo **Q-72 (b)** (đã chốt); tồn không âm theo đề xuất (a) của **Q-73**; tự trừ theo đề xuất của **Q-75**; cảnh báo theo đề xuất của **Q-76**. Q-71, Q-73, Q-75…Q-77 đang **Mở**, mặc định chưa được chủ dự án xác nhận.
- Mọi bảng có `tenant_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY` cùng migration (bất biến 1).
- Kiểm ở server: thiếu quyền → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi. Kho tổng (`branch_id` rỗng) chỉ người có phạm vi `all` thấy.
- Mỗi thao tác ghi có audit cùng transaction (bất biến 8). Audit và log chỉ chứa id, mã, số dòng; không tên khách, SĐT, liên hệ nhà cung cấp hay ghi chú tự do.
- Push chỉ cho cảnh báo kho (US-INV-10), chỉ tới user có quyền phủ kho đó (bất biến 2), không hiện tên sản phẩm trên màn hình khóa khi tenant bật chế độ riêng tư. Không gửi tin Zalo. Test không gọi dịch vụ thật.

## US-INV-01: Bật kho theo gói và quyền

**Là** Chủ sở hữu, **tôi muốn** kho chỉ mở khi gói của spa có tính năng kho và chỉ người được cấp quyền dùng được, **để** spa chưa dùng kho không bị lộ hay sửa nhầm dữ liệu.

**Tiêu chí nghiệm thu**
- [ ] Given gói không có tính năng `inventory` trong `plans.features` When gọi bất kỳ API kho Then 403 `INVENTORY_DISABLED`, không ghi gì. Gói "Dùng thử" và gói của spa thật mặc định **không** có; seed dev có.
- [ ] Given gói bị đổi sang gói không có kho When gọi API kho Then 403; dữ liệu kho giữ nguyên, bật lại thì đọc được như cũ.
- [ ] `inventory.manage` (phạm vi `branch`, `all`) mặc định: Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ/Sale/KTV tắt (Q-71 (a)). `inventory.view` và `inventory.consume` giữ đúng `permissions.md` §2.
- [ ] Tenant cũ được cấp thêm quyền cho role hệ thống bằng migration; tenant mới nhận đúng khi tạo; custom role đã có không tự đổi; cache quyền bị làm mới.
- [ ] Người tạo/sửa role không cấp được quyền kho hay phạm vi lớn hơn của mình (bất biến 3).
- [ ] Thiếu quyền chức năng → 403 trước khi xét gói.

**Ghi chú:** bỏ cờ `phase: 2` của `inventory.*` để màn sửa role cho tích khi gói có kho (vẫn chống leo thang). Super Admin bật kho bằng đổi gói qua hàm đã có; không thêm hàm hay ngoại lệ RLS.
**Ưu tiên:** Must · **Ước lượng:** M

## US-INV-02: Danh mục sản phẩm / vật tư và quy đổi đơn vị

**Là** Chủ sở hữu, **tôi muốn** khai báo sản phẩm, vật tư và cách quy đổi đơn vị, **để** mọi phiếu kho cộng trừ cùng một đơn vị gốc.

**Tiêu chí nghiệm thu**
- [ ] Sản phẩm có mã, tên, loại (`retail` bán lẻ, `consumable` tiêu hao), đơn vị gốc, trạng thái đang dùng / lưu trữ. Mã duy nhất trong tenant (không phân biệt hoa thường); trùng → 409.
- [ ] Quy đổi (ví dụ hộp → ống → ml): mỗi đơn vị phụ có hệ số dương về đơn vị gốc; trùng tên đơn vị trong một sản phẩm → 422.
- [ ] Given sản phẩm đã có phiếu kho When đổi đơn vị gốc Then 409. Đổi hệ số quy đổi không làm đổi số của phiếu cũ.
- [ ] Không xóa; lưu trữ. Sản phẩm lưu trữ không nhận phiếu nhập mới hay định mức mới; vẫn kiểm kê, hủy, đảo phiếu được để về 0.
- [ ] Quyền: ghi cần `inventory.manage` phạm vi `all` (danh mục chung toàn spa, Q-71 (a)); đọc cần `inventory.view` hoặc `inventory.manage`.
- [ ] Sửa dùng khóa lạc quan `version` (409 `VERSION_CONFLICT`). Danh sách phân trang cursor, p95 < 300 ms với 2.000 sản phẩm.
- [ ] Tenant B không thấy, không sửa sản phẩm của tenant A (404).

**Ghi chú:** không có giá bán, giá vốn, FIFO (Q-77 (a); Phase 2).
**Ưu tiên:** Must · **Ước lượng:** M

## US-INV-03: Kho và nhà cung cấp

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** khai báo kho của từng cơ sở, kho tổng và nhà cung cấp, **để** biết hàng nằm ở đâu và mua của ai.

**Tiêu chí nghiệm thu**
- [ ] Kho có tên, `branch_id` (rỗng = kho tổng), trạng thái; một cơ sở có từ 1 kho trở lên; cơ sở đã lưu trữ không nhận kho mới. Cơ sở của kho không đổi được sau khi tạo.
- [ ] Kho của cơ sở: ghi cần `inventory.manage` phủ cơ sở đó; kho tổng cần `all`. Quản lý cơ sở A gọi kho cơ sở B hoặc kho tổng → 404.
- [ ] Nhà cung cấp (tên, liên hệ, ghi chú) là danh mục toàn spa: ghi cần `all`, đọc cần `inventory.view` hoặc `inventory.manage`. Liên hệ không vào log hay audit.
- [ ] Không xóa; lưu trữ. Kho còn tồn khác 0 không lưu trữ được (409); kiểm này hoàn chỉnh khi có sổ kho (US-INV-04).
- [ ] Danh sách chỉ trả kho trong phạm vi; tenant khác → 404.

**Ưu tiên:** Must · **Ước lượng:** M

## US-INV-04: Ghi sổ kho (nhập, kiểm kê, hủy, chuyển kho, đảo phiếu)

**Là** Quản lý, **tôi muốn** mọi thay đổi tồn đi qua phiếu kho không sửa được, **để** số tồn luôn giải thích được.

**Tiêu chí nghiệm thu**
- [ ] Mỗi dòng sổ có: kho, sản phẩm, loại (nhập, xuất bán, xuất tiêu hao, chuyển đi, chuyển đến, kiểm kê, hủy), số lượng có dấu khác 0 theo đơn vị gốc, số lô, hạn dùng, mã phiếu gom dòng, người ghi, thời điểm. Dấu phải đúng loại (nhập > 0, xuất/hủy < 0).
- [ ] Given dòng sổ đã ghi When `spa_app` UPDATE, DELETE hoặc TRUNCATE Then DB từ chối (quyền + trigger).
- [ ] `spa_app` không INSERT/UPDATE/DELETE trực tiếp được bảng tồn; bảng tồn đổi trong cùng transaction với dòng sổ. Không route nào nhận số tồn để ghi đè.
- [ ] Với mọi (kho, sản phẩm, lô): tồn = tổng số lượng trong sổ, kể cả khi nhiều phiếu ghi đồng thời.
- [ ] Tồn không âm (Q-73 (a)): phiếu làm âm → 409 `INSUFFICIENT_STOCK`, cả phiếu không ghi dòng nào.
- [ ] Một số lô của một sản phẩm có đúng một hạn dùng; gửi hạn khác → 409. Lô và hạn không bắt buộc.
- [ ] Kiểm kê: gửi số đếm được; server khóa dòng tồn, ghi phần chênh lệch thành dòng sổ; chênh 0 thì không ghi dòng.
- [ ] Chuyển kho: một cặp dòng (đi, đến) cùng transaction, tổng bằng 0, giữ lô và hạn; cần `inventory.manage` phủ **cả hai** kho.
- [ ] Sửa sai bằng phiếu đảo trỏ tới phiếu gốc; một phiếu chỉ đảo một lần; đảo làm tồn âm → 409.
- [ ] Gửi lại cùng khóa idempotency trả kết quả cũ, không ghi thêm; cùng khóa khác nội dung → 409.
- [ ] Audit cùng transaction cho mỗi phiếu.
- [ ] Không có route xuất bán (loại này chỉ chừa trong sổ cho Phase 2).

**Ghi chú:** ghi cần `inventory.manage` phủ kho.
**Ưu tiên:** Must · **Ước lượng:** L

## US-INV-05: Xem tồn và sổ kho theo phạm vi

**Là** Quản lý hoặc Bác sỹ, **tôi muốn** đọc tồn và lịch sử phiếu qua API, **để** biết còn gì và vì sao số thay đổi.

**Tiêu chí nghiệm thu**
- [ ] Cần `inventory.view` (hoặc `inventory.manage`) phủ kho: Chủ sở hữu và Bác sỹ `all`, Quản lý `branch`; Sale, KTV → 403.
- [ ] Tồn lọc theo kho, sản phẩm, lô; sổ lọc theo kho, sản phẩm, loại, khoảng thời gian; cursor, tối đa 50 dòng/trang; p95 < 300 ms với 100.000 dòng sổ.
- [ ] Người phạm vi `branch` không thấy kho cơ sở khác và kho tổng, kể cả khi lọc theo id (404).
- [ ] Phản hồi không chứa tên khách, SĐT hay dữ liệu lịch hẹn ngoài id.
- [ ] Tenant khác → không thấy.

**Ghi chú:** cảnh báo tồn thấp, sắp hết hạn và push ở US-INV-10.
**Ưu tiên:** Must · **Ước lượng:** S

## US-INV-06: Định mức vật tư theo dịch vụ

**Là** Chủ sở hữu, **tôi muốn** khai báo mỗi dịch vụ dùng vật tư gì và bao nhiêu, **để** sau này kho tính được tiêu hao.

**Tiêu chí nghiệm thu**
- [ ] Định mức gắn dịch vụ đã có (`services`) với sản phẩm loại tiêu hao và số lượng dương theo đơn vị gốc (ví dụ facial = 5 ml serum + 1 mặt nạ); mỗi sản phẩm một dòng cho mỗi dịch vụ.
- [ ] Đọc và thay cả bộ định mức của một dịch vụ trong một lần, có khóa lạc quan; tối đa 50 dòng.
- [ ] Dịch vụ hoặc sản phẩm của tenant khác → 404/422; sản phẩm bán lẻ hoặc đã lưu trữ → 422.
- [ ] Ghi cần `inventory.manage` phạm vi `all`; đọc cần `inventory.view` hoặc `inventory.manage`.
- [ ] Audit cùng transaction.

**Ghi chú:** một định mức chung toàn spa, không riêng theo cơ sở.
**Ưu tiên:** Must · **Ước lượng:** S

## US-INV-07: Xuất vật tư dùng cho buổi làm

**Là** KTV, **tôi muốn** ghi vật tư đã dùng cho buổi làm của mình, **để** kho trừ đúng (brief §5).

**Tiêu chí nghiệm thu**
- [ ] Cần `inventory.consume`. Phạm vi `assigned` (KTV): bắt buộc mã lịch hẹn, chỉ lịch mà user là người làm, trạng thái Đã check-in, Đang làm hoặc Hoàn thành, và kho thuộc đúng cơ sở của lịch; sai → 404 (lịch/kho ngoài phạm vi) hoặc 409 (trạng thái).
- [ ] KTV đọc được đúng định mức của dịch vụ trong lịch đó, danh sách kho của cơ sở và các lô còn hàng (số lô, hạn dùng, không có số lượng) của sản phẩm trong định mức; không đọc được tồn, sổ kho hay danh mục đầy đủ.
- [ ] Phạm vi `assigned` chỉ xuất được sản phẩm có trong định mức đó (ngoài định mức → 422). Phiếu ghi rõ lô; không tự chọn lô theo hạn khi xuất tay (FEFO chỉ dùng cho tự trừ, US-INV-09).
- [ ] Phạm vi `branch`/`all` xuất tiêu hao được cho kho trong phạm vi, mã lịch hẹn không bắt buộc.
- [ ] Phiếu là loại xuất tiêu hao trong cùng sổ, cùng luật tồn không âm, idempotency, audit của US-INV-04.
- [ ] Lịch hẹn không đổi trạng thái hay phiên bản vì phiếu kho.

**Ghi chú:** đây là xuất **bằng tay**, cho phần dùng thêm so với định mức (KTV) hoặc vật tư ngoài định mức (Quản lý, phạm vi `branch`/`all`) (Q-75 (4a)). Tự trừ theo định mức khi lịch hoàn thành ở US-INV-09.
**Ưu tiên:** Should · **Ước lượng:** M

## US-INV-08: Đơn đặt hàng nhà cung cấp

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** đặt hàng nhà cung cấp và nhận hàng theo đơn, **để** biết đã đặt gì, đã về bao nhiêu và nhập kho đúng (Q-72 (b)).

**Tiêu chí nghiệm thu**
- [ ] Đơn có nhà cung cấp, kho nhận, ghi chú, trạng thái: nháp → đã duyệt → nhận một phần → hoàn tất; nháp/đã duyệt hủy được (lý do bắt buộc). Dòng: sản phẩm (không lưu trữ), số lượng đặt > 0 theo đơn vị nhập (quy về đơn vị gốc), tối đa 100 dòng.
- [ ] Tạo/sửa nháp cần `inventory.manage` phủ kho nhận; duyệt cần `inventory.manage` phủ kho nhận và người duyệt khác người tạo khi tenant bật "bắt buộc người khác duyệt" (mặc định tắt). Chuyển trạng thái sai thứ tự → 409.
- [ ] Nhận hàng: một lần nhận ghi một phiếu nhập (US-INV-04) có lô, hạn dùng, mỗi dòng sổ trỏ tới dòng đơn; tổng đã nhận vượt số đặt → 422; nhận đủ mọi dòng thì đơn tự sang hoàn tất, chưa đủ thì nhận một phần. Đóng đơn khi còn thiếu: chuyển hoàn tất kèm lý do.
- [ ] Đơn đã duyệt không sửa dòng; sửa dùng khóa lạc quan `version`.
- [ ] Danh sách lọc theo trạng thái, nhà cung cấp, kho; cursor; phạm vi `branch` chỉ thấy đơn của kho trong phạm vi, kho tổng cần `all`.
- [ ] Audit cùng transaction mỗi lần chuyển trạng thái và mỗi lần nhận; không ghi liên hệ nhà cung cấp.
- [ ] RLS, tenant khác → 404.

**Ghi chú:** không có giá, tiền hàng, công nợ nhà cung cấp.
**Ưu tiên:** Must · **Ước lượng:** L

## US-INV-09: Tự trừ vật tư khi lịch hẹn hoàn thành

**Là** Chủ sở hữu, **tôi muốn** kho tự trừ vật tư theo định mức khi lịch hẹn hoàn thành, **để** tồn đúng mà KTV không phải ghi tay mỗi buổi.

**Tiêu chí nghiệm thu**
- [ ] Bật/tắt trong Cài đặt kho, mặc định **tắt** (Q-75 (3a)); cần `inventory.manage` phạm vi `all` để đổi; audit.
- [ ] Khi bật: sự kiện `appointment.completed` (hợp đồng phiên bản 1: `appointmentId`, `customerId`, `serviceId`, `branchId`, có test hợp đồng) tạo phiếu xuất tiêu hao theo định mức của dịch vụ vào kho của cơ sở lịch hẹn (kho mặc định của cơ sở), chọn lô theo Q-75 (1a), trừ đủ định mức; phiếu xuất tay gắn lịch là phần dùng thêm, không bị trừ ngược (Q-75 (4a)).
- [ ] Idempotent: chạy lại cùng sự kiện không trừ hai lần (ràng buộc DB theo lịch, sản phẩm, lô cho dòng tự trừ lần đầu; "Trừ lại" ràng buộc theo phiếu cần xử lý nên nhập lại cùng số lô vẫn trừ lại được); phiếu xuất tay của US-INV-07 không bị ràng buộc này chặn.
- [ ] Thiếu hàng: lịch **vẫn hoàn thành** (kho không chặn đặt lịch); trừ phần đủ, phần thiếu thành "phiếu cần xử lý" hiện cho Quản lý, xử lý bằng nhập/chuyển rồi bấm "Trừ lại", hoặc bỏ qua kèm lý do (Q-73 (a), Q-75 (2a)).
- [ ] Chỉ lịch hoàn thành **sau mốc bật** tự trừ được xét; bật muộn không trừ bù lịch cũ.
- [ ] Không mất sự kiện: pub/sub không giữ sự kiện khi worker tắt nên có đối soát (lịch hoàn thành trong 48 giờ, sau mốc bật, chưa có phiếu tự trừ hoặc phiếu cần xử lý thì xử lý lại), chạy bằng job theo từng tenant, không liệt kê tenant chéo; handler ghép với handler campaign hiện có của `appointment.completed`, không thay nó (test campaign giữ nguyên kỳ vọng).
- [ ] Lịch hẹn không đổi trạng thái hay `version` vì kho. Tắt tính năng hoặc gói không có kho: không tạo dòng sổ nào (có test).
- [ ] Audit với actor hệ thống, chỉ id.

**Ưu tiên:** Must · **Ước lượng:** L

## US-INV-10: Cảnh báo tồn thấp và sắp hết hạn

**Là** Quản lý, **tôi muốn** được báo khi sản phẩm xuống dưới mức tối thiểu hoặc lô sắp hết hạn, **để** đặt hàng và dùng hàng kịp.

**Tiêu chí nghiệm thu**
- [ ] Mức tồn tối thiểu theo sản phẩm × kho (Q-76 (1a)), ≥ 0, sửa cần `inventory.manage` phủ kho; ngưỡng sắp hết hạn mặc định 30 ngày, tenant đổi 7–180 (Q-76 (2a)).
- [ ] Danh sách cảnh báo (tồn dưới mức, lô còn tồn sắp hết hạn hoặc đã hết hạn) đọc theo phạm vi `inventory.view`/`inventory.manage`.
- [ ] Mỗi ngày 08:00 giờ Việt Nam: một push tổng hợp cho từng user có `inventory.manage` phủ kho có cảnh báo (bất biến 2); không gửi khi không có cảnh báo mới; chế độ riêng tư thì không hiện tên sản phẩm; job idempotent theo ngày.
- [ ] Tổng quan: mục "Lưu ý hôm nay" thêm "N sản phẩm dưới tồn tối thiểu", "N lô sắp hết hạn" theo phạm vi người xem (demo `Dashboard.tsx`).
- [ ] Phiếu cần xử lý của US-INV-09 cũng hiện ở danh sách cảnh báo.
- [ ] Job hằng ngày chạy theo từng tenant (job tự hẹn trong `withTenant`), không có đường liệt kê tenant chéo.

**Ưu tiên:** Should · **Ước lượng:** M

## US-INV-11: Giao diện danh mục: Sản phẩm, Nhà cung cấp, Kho

**Là** Chủ sở hữu hoặc Quản lý, **tôi muốn** quản lý danh mục kho trên web và điện thoại, **để** không cần gọi API.

**Tiêu chí nghiệm thu**
- [ ] Mục "Sản phẩm & kho" trên menu chỉ hiện khi gói có kho và user có ít nhất một quyền kho; tab theo demo: Sản phẩm, Dịch vụ & định mức, Tồn kho, Phiếu kho, Nhà cung cấp, thêm Đơn đặt hàng và Cài đặt kho (kho, ngưỡng, tự trừ).
- [ ] Sản phẩm: tìm theo tên/mã, lọc loại, tạo/sửa (đơn vị gốc, quy đổi), lưu trữ/mở lại, huy hiệu "Sắp hết hàng" theo mức tối thiểu; không có ô giá (Q-77 (a)).
- [ ] Nhà cung cấp và kho: tạo, sửa, lưu trữ; kho tổng chỉ hiện với phạm vi `all`.
- [ ] Cài đặt kho (bật tự trừ, kho mặc định từng cơ sở, ngưỡng hạn dùng, bắt buộc người khác duyệt) và mức tồn tối thiểu sửa được trên giao diện, đúng quyền.
- [ ] Nút ghi ẩn khi thiếu quyền; server vẫn là nơi kiểm (403/404 hiện thông báo tiếng Việt).
- [ ] 1280 px và 390 px, sáng/tối, theo demo (`definition-of-done.md` §7); i18n `vi.json`.

**Ưu tiên:** Must · **Ước lượng:** M

## US-INV-12: Giao diện tồn kho và phiếu kho

**Là** Quản lý, **tôi muốn** xem tồn và lập phiếu trên giao diện, **để** nhập, chuyển, kiểm kê, hủy hằng ngày.

**Tiêu chí nghiệm thu**
- [ ] Tồn kho theo kho × sản phẩm × lô, hạn dùng, trạng thái (đủ, sắp hết, hết hạn); lọc kho/sản phẩm; cursor.
- [ ] Phiếu kho: lập phiếu nhập, xuất tiêu hao, chuyển kho, kiểm kê, hủy, nhiều dòng một phiếu, nhập theo đơn vị bất kỳ của sản phẩm (hiện số quy đổi); gửi kèm khóa idempotency, bấm hai lần không ghi hai phiếu; lỗi `INSUFFICIENT_STOCK` hiện rõ dòng nào thiếu.
- [ ] Lịch sử phiếu, chi tiết phiếu, nút "Đảo phiếu" (một lần, có xác nhận).
- [ ] Không có nút "Bán sản phẩm".

**Ưu tiên:** Must · **Ước lượng:** L

## US-INV-13: Giao diện định mức dịch vụ và đơn đặt hàng

**Tiêu chí nghiệm thu**
- [ ] Tab Dịch vụ & định mức: mỗi dịch vụ một bảng định mức, sửa cả bộ (theo demo "Định mức tiêu hao").
- [ ] Đơn đặt hàng: danh sách theo trạng thái, tạo/sửa nháp, duyệt, hủy, nhận hàng (nhập lô, hạn, số nhận từng dòng, hiện còn thiếu), đóng đơn thiếu kèm lý do.
- [ ] Cảnh báo (US-INV-10) có nút "Tạo đơn đặt hàng" điền sẵn sản phẩm dưới mức của kho đó.

**Ưu tiên:** Should · **Ước lượng:** M

## US-INV-14: KTV ghi vật tư từ lịch hẹn

**Là** KTV, **tôi muốn** ghi vật tư ngay ở lịch hẹn của mình, **để** không phải mở trang kho.

**Tiêu chí nghiệm thu**
- [ ] Ở chi tiết lịch hẹn và "Lịch của tôi", lịch Đã check-in/Đang làm/Hoàn thành có nút "Xuất vật tư" khi user có `inventory.consume` và gói có kho; chọn sản phẩm trong định mức, lô (không hiện số tồn), số lượng (US-INV-07).
- [ ] Hiện trạng thái tự trừ của lịch đó (đã trừ, cần xử lý) khi US-INV-09 bật.
- [ ] KTV không thấy tab tồn, phiếu, danh mục đầy đủ.

**Ưu tiên:** Should · **Ước lượng:** S

## Ngoài phạm vi S8

Bán sản phẩm tại quầy, thu tiền; giá bán, giá vốn FIFO và mọi cột giá (Q-77); tiền hàng, công nợ nhà cung cấp; gói liệu trình (Q-35); nhập/xuất Excel kho; FEFO khi xuất tay (KTV chọn lô); push tức thời theo từng phiếu.

## Câu hỏi mở

Chi tiết và đề xuất ở `docs/plan/open-questions.md`.

- **Q-71:** quyền cho thao tác ghi kho.
- **Q-72:** đã chốt (b), có API quy trình đơn đặt hàng.
- **Q-73:** tồn kho có được âm không.
- **Q-74:** đã chốt, kho đầy đủ trừ bán hàng làm ở S8.
- **Q-75:** tự trừ vật tư (chọn lô, thiếu hàng, bật/tắt, xuất tay cùng lịch).
- **Q-76:** cảnh báo kho (mức tối thiểu, ngưỡng hạn dùng, cách gửi).
- **Q-77:** giá trên sản phẩm.
