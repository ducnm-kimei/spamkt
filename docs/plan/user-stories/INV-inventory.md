# INV — Kho (Phase 1: dữ liệu, quyền, điểm nối, API khung)

Brief: §11 (thực thể và điểm nối kho), §1 (Phase 1 "chỉ thiết kế dữ liệu + API skeleton"), §4 (kho gắn `branch_id`), §5 (quyền kho), §12, §13 · Phase: 1 · Sprint: S8 (US-INV-01…09) · Trạng thái: nháp · Cập nhật: 2026-12-01

Quy ước chung:
- Phase 1 **không có giao diện kho**, không bán hàng, không thu tiền (brief §11, §1). Trang demo `Inventory.tsx` không làm.
- **Tồn kho = tổng các phiếu nhập/xuất** (bất biến 9). Sổ kho `stock_movement` chỉ ghi thêm; bảng tồn `stock_balance` chỉ đổi theo sổ; không có API nhập thẳng số tồn.
- Tên bảng trong story theo brief §11 (số ít); tên bảng và cột thật chốt ở S8-01 (`erd.md`).
- Quyền: `inventory.view`, `inventory.consume` đã có trong danh mục; `inventory.manage` cho thao tác ghi theo đề xuất (a) của **Q-71**. Phạm vi API ghi theo đề xuất (a) của **Q-72**; tồn không âm theo đề xuất (a) của **Q-73**. Ba câu đang **Mở**, mặc định chưa được chủ dự án xác nhận.
- Mọi bảng có `tenant_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY` cùng migration (bất biến 1).
- Kiểm ở server: thiếu quyền → 403; bản ghi ngoài phạm vi hoặc tenant khác → 404 cùng thân lỗi. Kho tổng (`branch_id` rỗng) chỉ người có phạm vi `all` thấy.
- Mỗi thao tác ghi có audit cùng transaction (bất biến 8). Audit và log chỉ chứa id, mã, số dòng; không tên khách, SĐT, liên hệ nhà cung cấp hay ghi chú tự do.
- Không realtime, không push, không gửi tin Zalo. Test không gọi dịch vụ thật.

## US-INV-01: Bật kho theo gói và quyền

**Là** Chủ sở hữu, **tôi muốn** kho chỉ mở khi gói của spa có tính năng kho và chỉ người được cấp quyền dùng được, **để** spa chưa dùng kho không bị lộ hay sửa nhầm dữ liệu.

**Tiêu chí nghiệm thu**
- [ ] Given gói không có tính năng `inventory` trong `plans.features` When gọi bất kỳ API kho Then 403 `INVENTORY_DISABLED`, không ghi gì. Gói "Dùng thử" và gói của spa thật mặc định **không** có; seed dev có.
- [ ] Given gói bị đổi sang gói không có kho When gọi API kho Then 403; dữ liệu kho giữ nguyên, bật lại thì đọc được như cũ.
- [ ] `inventory.manage` (phạm vi `branch`, `all`) mặc định: Chủ sở hữu `all`, Quản lý `branch`, Bác sỹ/Sale/KTV tắt (Q-71 (a)). `inventory.view` và `inventory.consume` giữ đúng `permissions.md` §2.
- [ ] Tenant cũ được cấp thêm quyền cho role hệ thống bằng migration; tenant mới nhận đúng khi tạo; custom role đã có không tự đổi; cache quyền bị làm mới.
- [ ] Người tạo/sửa role không cấp được quyền kho hay phạm vi lớn hơn của mình (bất biến 3).
- [ ] Thiếu quyền chức năng → 403 trước khi xét gói.

**Ghi chú:** `inventory.*` vẫn mang cờ `phase: 2` nên màn sửa role chưa cho tích (không làm giao diện ở Phase 1). Super Admin bật kho bằng đổi gói qua hàm đã có; không thêm hàm hay ngoại lệ RLS.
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

**Ghi chú:** không có giá bán, giá vốn, FIFO (Phase 2).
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

**Ghi chú:** cảnh báo tồn thấp, sắp hết hạn và push cho quản lý là Phase 2.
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
- [ ] Phạm vi `assigned` chỉ xuất được sản phẩm có trong định mức đó (ngoài định mức → 422). Phiếu ghi rõ lô; không tự chọn lô theo hạn (FEFO để Phase 2).
- [ ] Phạm vi `branch`/`all` xuất tiêu hao được cho kho trong phạm vi, mã lịch hẹn không bắt buộc.
- [ ] Phiếu là loại xuất tiêu hao trong cùng sổ, cùng luật tồn không âm, idempotency, audit của US-INV-04.
- [ ] Lịch hẹn không đổi trạng thái hay phiên bản vì phiếu kho.

**Ghi chú:** đây là xuất **bằng tay**. Tự tạo phiếu khi lịch hoàn thành là Phase 2 (US-INV-09).
**Ưu tiên:** Should · **Ước lượng:** M

## US-INV-08: Dữ liệu đơn đặt hàng

**Là** Chủ sở hữu, **tôi muốn** dữ liệu đơn đặt hàng được chuẩn bị sẵn, **để** Phase 2 làm quy trình mua hàng mà không sửa sổ kho.

**Tiêu chí nghiệm thu**
- [ ] Có đơn đặt hàng (nhà cung cấp, kho nhận, trạng thái nháp → đã duyệt → nhận một phần → hoàn tất) và dòng (sản phẩm, số lượng đặt > 0 theo đơn vị gốc).
- [ ] Dòng sổ loại nhập trỏ được tới một dòng đơn hàng cùng tenant, cùng sản phẩm và kho; ràng buộc ở DB.
- [ ] Phase 1 **không có route** đơn đặt hàng (Q-72 (a)).
- [ ] RLS và quyền DB như mọi bảng kho; test cách ly tenant.

**Ưu tiên:** Should · **Ước lượng:** S

## US-INV-09: Điểm nối cho kho Phase 2

**Là** Chủ sở hữu, **tôi muốn** lịch hẹn hoàn thành có thể nối vào kho sau này, **để** bật tự trừ vật tư mà không sửa phần đặt lịch.

**Tiêu chí nghiệm thu**
- [ ] Sự kiện `appointment.completed` (đã có, ghi cùng transaction khi lịch chuyển Hoàn thành) giữ hợp đồng phiên bản 1: `appointmentId`, `customerId`, `serviceId`, `branchId`; có test hợp đồng.
- [ ] Sổ kho lưu được nguồn là lịch hẹn và có ràng buộc để Phase 2 không tự ghi hai lần cho cùng một lịch, sản phẩm và lô; phiếu xuất tay của US-INV-07 không bị ràng buộc này chặn.
- [ ] Phase 1: hoàn thành lịch **không** tạo dòng sổ nào, kể cả khi gói có kho (có test).
- [ ] `erd.md` ghi cho Phase 2: pub/sub không giữ sự kiện khi worker tắt nên cần đối soát; bộ đăng ký sự kiện chỉ giữ một handler mỗi loại nên phải ghép với handler campaign hiện có; thiếu vật tư không được chặn việc hoàn thành lịch (Q-73).

**Ưu tiên:** Must · **Ước lượng:** S

## Ngoài phạm vi Phase 1

Giao diện kho; bán sản phẩm tại quầy, thu tiền; giá vốn FIFO và mọi cột giá; gói liệu trình (Q-35); tự tạo phiếu xuất khi lịch hoàn thành; cảnh báo và push tồn thấp / sắp hết hạn; API quy trình đơn đặt hàng; nhập/xuất Excel kho.

## Câu hỏi mở

Chi tiết và đề xuất ở `docs/plan/open-questions.md`.

- **Q-71:** quyền cho thao tác ghi kho.
- **Q-72:** API khung gồm những thao tác nào.
- **Q-73:** tồn kho có được âm không.
