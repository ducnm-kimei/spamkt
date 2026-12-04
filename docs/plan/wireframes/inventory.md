# Wireframe: Sản phẩm & kho

Mục đích: quản lý danh mục, tồn theo lô/hạn dùng và chứng từ kho; không thu tiền. Story: US-INV-11…14 (liên quan US-INV-01…10). Vai trò: Chủ sở hữu, Quản lý; Bác sỹ chỉ xem; KTV chỉ “Xuất vật tư” từ lịch hẹn.

Nguồn: demo `docs/design/demo/src/pages/Inventory.tsx`, `Dashboard.tsx`; khung `app-shell.md`; quyền `permissions.md` §7.10, câu lỗi §7.11; cột/trạng thái `erd.md` mục 17. Q-71, Q-73, Q-75, Q-76, Q-77 theo đề xuất (a), **mặc định, chưa xác nhận bởi chủ dự án**; wireframe không tự chốt câu hỏi mở.

## Điều hướng và danh sách (PC)

Route `/kho` mở tab đầu tiên được phép (mặc định Sản phẩm). Tám tab: Sản phẩm `/kho/san-pham`; Dịch vụ & định mức `/kho/dinh-muc`; Tồn kho `/kho/ton`; Phiếu kho `/kho/phieu`; Đơn đặt hàng `/kho/don-dat-hang`; Nhà cung cấp `/kho/nha-cung-cap`; Cảnh báo `/kho/canh-bao`; Cài đặt kho `/kho/cai-dat`.

```text
+------------------------------------------------------------------------+
| CHẤT LƯỢNG TỪ NHỮNG ĐIỀU NHỎ                                           |
| [1] Sản phẩm & kho                                  [+ Thêm sản phẩm] |
| Kiểm soát từng sản phẩm, an tâm trong từng liệu trình.                   |
| [Sản phẩm] [Dịch vụ & định mức] [Tồn kho] [Phiếu kho]                     |
| [Đơn đặt hàng] [Nhà cung cấp] [Cảnh báo] [Cài đặt kho]                    |
+------------------------------------------------------------------------+
```

[1] Chỉ vẽ nội dung bên phải sidebar, dưới topbar; kiểu đầu trang, thẻ, nút và hộp thoại theo demo. PC: thanh tab đủ rộng nằm một hàng, co hẹp thì cuộn ngang. Chọn kho trong các tab nghiệp vụ thay bộ chọn cơ sở của demo; bộ lọc topbar không mở rộng quyền. `all` mới thấy kho tổng (`branch_id = null`).

## Khác demo

| Demo | S8 áp dụng |
| --- | --- |
| “Bán sản phẩm”, chọn khách | Bỏ cả hành động và trường khách; không có luồng bán hàng. |
| Giá bán, giá vốn | Bỏ mọi ô/cột giá; Q-77 (a), mặc định chưa xác nhận. |
| Hộp “Thêm nhóm” | Bỏ; nhóm là chữ tự do, gợi ý từ nhóm đã có. |
| “Chỉnh sửa dịch vụ” | Bỏ nút sửa tại kho; chỉ link tới Cài đặt đặt lịch theo quyền. |
| “Ẩn/Mở bán” | Đổi thành “Lưu trữ/Mở lại”. |
| Năm tab | Thêm Đơn đặt hàng, Cảnh báo, Cài đặt kho. |
| Chọn cơ sở, tồn gộp và lô cuối | Chọn kho; từng kho × sản phẩm × lô, kèm hạn dùng. |
| Thẻ sản phẩm | Bảng trên PC, thẻ trên mobile; giữ kiểu đầu trang của demo. |

## Sản phẩm

```text
+------------------------------------------------------------------------+
| [2] Tìm tên/mã [            ] Loại [Tất cả v] Trạng thái [Đang dùng v] |
| Mã    | Tên         | Nhóm | Loại     | ĐV gốc | Tồn | Cảnh báo         |
| VT01  | Tinh chất   | Da   | Tiêu hao | Ống    |  17 | Sắp hết hàng    |
| BL01  | Kem dưỡng  | Da   | Bán lẻ   | Chai   |  30 | —               |
| [Xem chi tiết] [Sửa] [Lưu trữ/Mở lại]                    [Xem thêm]    |
+------------------------------------------------------------------------+
```

[2] Lọc loại Bán lẻ/Tiêu hao (`retail`/`consumable`), trạng thái Đang dùng/Đã lưu trữ/Tất cả (`active`/`archived`). Tồn tổng theo đơn vị gốc, chỉ cộng các kho được phép xem; huy hiệu “Sắp hết hàng” khi có kho trong phạm vi dưới mức tối thiểu. Danh sách cursor ≤ 50 dòng/trang; “Xem thêm” giữ bộ lọc. Nút tạo/sửa/lưu trữ/mở lại chỉ khi `inventory.manage` `all`.

## Form sản phẩm

```text
+--------------------------------------------------------------+
| [3] Thêm / Sửa sản phẩm                                   [X] |
| Mã [VT01]                 Tên [Tinh chất                 ]    |
| Nhóm [Chăm sóc da        v] (nhập tự do, có gợi ý)             |
| Loại [Tiêu hao v]         Đơn vị gốc [Ống]                    |
| Quy đổi: Tên đơn vị       Hệ số                              |
|          [Hộp       ]     [10]     1 hộp = 10 ống             |
| [+ Thêm đơn vị] [Xóa dòng]                    [Hủy] [Lưu]   |
+--------------------------------------------------------------+
```

[3] Mã 1–40, tên 1–200, nhóm ≤ 60, đơn vị 1–20 ký tự; loại khóa sau tạo. Đơn vị gốc khóa khi đã có dòng sổ kho: `BASE_UNIT_LOCKED` → “Sản phẩm đã có sổ kho, không đổi được đơn vị gốc.” Quy đổi hệ số > 0, tên không trùng nhau/đơn vị gốc; thay cả bộ khi lưu, không đổi phiếu cũ. `PRODUCT_CODE_TAKEN`, `UNIT_NAME_DUPLICATE` hiện dưới trường; lưu kèm `version`, xung đột không ghi đè. Lưu trữ bị `PURCHASE_ORDER_OPEN`: dẫn tới đơn đang mở để hủy/đóng thiếu theo trạng thái.

## Dịch vụ & định mức

```text
+--------------------------------------------------------------------+
| [4] Dịch vụ [Tìm tên…           ] [Mở Cài đặt đặt lịch]             |
| Chăm sóc da cơ bản [Đang chọn] | Định mức mỗi lượt                  |
| Peel da                        | Vật tư tiêu hao | Lượng | ĐV gốc  |
|                                | Tinh chất       | 2     | Ống     |
|                                | Bông            | 5     | Miếng   |
|                                | [Sửa định mức]                   |
+--------------------------------------------------------------------+
```

[4] Danh sách dịch vụ, bấm xem bộ định mức; chỉ chọn sản phẩm Tiêu hao đang dùng. “Sửa định mức” chỉ `inventory.manage` `all`: thêm/xóa dòng, số lượng > 0 theo đơn vị gốc, ≤ 50 dòng, không trùng sản phẩm; lưu **thay cả bộ** với version bộ định mức. `NORM_INVALID`, `PRODUCT_ARCHIVED` tại dòng; `VERSION_CONFLICT` → “Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.” Giữ bản đang nhập để đối chiếu, không tự ghi đè; link cài đặt chỉ hiện theo quyền đặt lịch.

## Tồn kho

```text
+------------------------------------------------------------------------+
| [5] Kho [Q.1 - Kho vật tư v]     Sản phẩm [Tên/mã…           ]           |
| [Cấu hình mức tối thiểu]                                               |
| Kho  | Sản phẩm | Lô   | Hạn        | Tồn | Tối thiểu | Trạng thái      |
| Q.1  | VT01     | L01  | 15/12/2026 | 12  | [20] [Lưu] | Sắp hết      |
| Q.1  | VT01     | L02  | 01/11/2027 |  5  | 20         | Sắp hết      |
| Q.1  | VT02     | —    | —          |  0  | 10         | Sắp hết      |
| L01 còn có huy hiệu: Sắp hết hạn.                                      |
| Tồn kho = tổng phiếu nhập/xuất; không sửa trực tiếp số tồn.             |
| [Sổ cái]                                                [Xem thêm]    |
| Cấu hình mức tối thiểu · Kho Q.1                                       |
| Sản phẩm [Tên/mã v]   Mức [10]               [Lưu] [Bỏ mức]             |
+------------------------------------------------------------------------+
```

[5] Các hàng tồn theo kho × sản phẩm × lô, lượng theo đơn vị gốc; không lô/không hạn hiện “—”. Mức tối thiểu là của **kho × sản phẩm**, lặp để tham chiếu, sửa tại một hàng cập nhật mọi lô của cặp đó; đánh giá Sắp hết theo tổng các lô, không so riêng từng lô. Nhãn Đủ/Sắp hết/Sắp hết hạn/Hết hạn có chữ, có thể đồng thời thiếu và gần hết hạn. Mốc hạn theo ngày Việt Nam, ngưỡng từ cài đặt. Chỉ `inventory.manage` phủ kho sửa mức tối thiểu tại chỗ; `branch` không có kho tổng. “Sổ cái” mở lịch sử đã lọc kho/sản phẩm, không có ô ghi đè tồn.

**Thiết lập ban đầu:** nút “Cấu hình mức tối thiểu” hiện khi có `inventory.manage` phủ kho đã chọn, kể cả kho chưa có dòng tồn/lô nào. Nút mở hộp chọn sản phẩm từ toàn bộ danh mục hợp lệ của spa, tìm tên/mã, không giới hạn vào sản phẩm đã có tồn/lô tại kho; nhập `min_quantity >= 0` theo đơn vị gốc. “Lưu” tạo/cập nhật cấu hình, “Bỏ mức” xóa riêng cấu hình đã có; cả hai kiểm quyền phủ kho. Chỉ lưu/xóa bản ghi `stock_min_levels` theo `(tenant_id, warehouse_id, product_id)`, không tạo dòng `stock_balances`, phiếu/dòng sổ hay lô để thiết lập mức.

Sản phẩm có cấu hình nhưng chưa có dòng tồn vẫn hiện một dòng tổng hợp **chỉ trên UI** như VT02: tồn 0, mức đã cấu hình, lô/hạn “—”; đây không phải dòng tồn/lô được tạo trong DB. Cảnh báo dưới mức bắt đầu từ `stock_min_levels`, `LEFT JOIN stock_balances`, tính tổng tồn bằng `COALESCE(SUM(quantity), 0)` rồi so `< min_quantity` theo ERD quyết định 64: bao gồm sản phẩm chưa có dòng tồn (tồn 0), không đợi nhập kho lần đầu. Bỏ mức không thay đổi tồn hay lịch sử phiếu.

## Phiếu kho

```text
+----------------------------------------------------------------------+
| [6] [Nhập kho] [Xuất tiêu hao] [Chuyển kho] [Kiểm kê] [Hủy hàng]       |
| Kho [Trong phạm vi v] Loại [Tất cả v]                                 |
| Mã   | Loại     | Kho | Số dòng | Người   | Thời điểm    | Nguồn       |
| PN01 | Nhập kho | Q.1 | 2       | Lan     | 02/12 09:00 | Tay         |
| XT01 | Tiêu hao | Q.1 | 3       | Hệ thống| 02/12 10:00 | Tự trừ      |
| PN02 | Nhập kho | Q.1 | 2       | Lan     | 02/12 11:00 | Nhận hàng   |
| [Xem chi tiết]                                           [Xem thêm]  |
+----------------------------------------------------------------------+
```

[6] Nhập kho/Chuyển kho/Kiểm kê/Hủy hàng cần `inventory.manage` phủ kho; Xuất tiêu hao cần `inventory.consume` `branch`/`all` phủ kho. Người chỉ có `assigned` dùng nút lịch hẹn. Chuyển kho phải phủ **cả hai** đầu; người xem phủ một đầu được thấy phiếu nhưng không tự có quyền đảo. Nguồn `manual` = Tay, `auto_deduct` = Tự trừ, `auto_retry` = Trừ lại, `purchase_receipt` = Nhận hàng. Thời điểm hiển thị `Asia/Ho_Chi_Minh`.

## Form và chi tiết phiếu

```text
+----------------------------------------------------------------------+
| [7] Phiếu kho - Loại [Chuyển kho v]                                 |
| Kho [Q.1 v]                                      Kho đích [Q.2 v]  |
| Sản phẩm | Đơn vị | Số lượng | Quy đổi | Lô  | Hạn dùng              |
| Dung dịch| Chai   | [1]      | = 50 ml | L01 | [01/11/2027]           |
| Bông     | Túi    | [2]      | = 100 g | —   | [—]                    |
| [+ Thêm dòng] [Xóa dòng]                     [Hủy] [Ghi phiếu]       |
| Chi tiết PN01: kho, loại, nguồn, người, thời điểm, ghi chú             |
| Dòng 1: Dung dịch · 1 chai = 50 ml · L01 · 01/11/2027                |
| [Đảo phiếu]                                                         |
+----------------------------------------------------------------------+
```

[7] Nhiều dòng: chọn sản phẩm, đơn vị gốc hoặc đơn vị quy đổi đã khai báo, số lượng, lô, hạn. Lô đã có tự điền hạn (kể cả không hạn), không sửa tùy ý; `LOT_EXPIRY_MISMATCH` → “Hạn dùng khác hạn đã ghi của lô này.” tại đúng dòng. Kho đích chỉ hiện cho Chuyển kho, khác kho xuất. Kiểm kê thay ô lượng bằng “Số đếm”, hiện tồn tham chiếu và chênh lệch trước khi xác nhận; chênh cuối do server tính khi ghi, không cập nhật tồn trực tiếp. Cho số đếm 0; lượng các phiếu khác > 0, lượng gốc tối đa 3 số thập phân.

[8] Một lần gửi dùng `Idempotency-Key`; khóa nút, hiện “Đang ghi…” tới khi có kết quả. Mất mạng giữ dữ liệu và cùng khóa/nội dung để thử lại; cùng khóa khác nội dung → `IDEMPOTENCY_KEY_REUSED`, không tự gửi lại với khóa mới khi chưa biết kết quả. `INSUFFICIENT_STOCK` → “Không đủ tồn kho.”, tô đúng `lines: [lineNo]`, focus dòng lỗi và giữ các dòng khác.

[9] Chi tiết chỉ đọc, có lượng đã nhập + đơn vị/hệ số chụp lúc ghi, lượng gốc, lô/hạn và liên kết phiếu gốc/phiếu đảo. “Đảo phiếu” mở xác nhận “Đảo toàn bộ phiếu này bằng một phiếu đối ứng?” [Quay lại] [Xác nhận đảo]; cần `inventory.manage` phủ mọi kho của phiếu. Ẩn khi đã đảo, là phiếu đảo hoặc nguồn Nhận hàng; `REVERSAL_NOT_ALLOWED` → “Phiếu này không đảo được.”; `ALREADY_REVERSED` → “Phiếu đã được đảo.” Tải lại chi tiết khi tranh chấp; không sửa/xóa phiếu đã ghi.

## Đơn đặt hàng

```text
+----------------------------------------------------------------------+
| [10] Đơn đặt hàng                                     [+ Tạo nháp]  |
| Trạng thái [Tất cả v] Nhà cung cấp [Tất cả v] Kho [Q.1 v]             |
| Mã   | Nhà cung cấp | Kho nhận | Trạng thái       | Đã nhận / Đặt   |
| DH01 | Đối tác A    | Q.1      | Nhận một phần    | 20 / 50 ống     |
| [Xem chi tiết]                                           [Xem thêm]  |
| Nháp: Nhà cung cấp [A v] Kho nhận [Q.1 v] Ghi chú [               ]   |
| Sản phẩm [VT01 v] Số đặt [5] Đơn vị [Hộp v] = 50 ống                 |
| [+ Thêm dòng] [Xóa dòng]                  [Lưu nháp] [Duyệt] [Hủy]  |
+----------------------------------------------------------------------+
```

[10] Lọc đủ Nháp (`draft`), Đã duyệt (`approved`), Nhận một phần (`partially_received`), Hoàn tất (`completed`), Đã hủy (`cancelled`). Xem theo kho nhận; ghi cần `inventory.manage` phủ kho. Đơn nháp ≥ 1, ≤ 100 dòng, mỗi sản phẩm một dòng; số đặt > 0 theo đơn vị đã chọn, kèm lượng gốc; ghi chú ≤ 1000 ký tự. Chỉ Nháp sửa dòng/ghi chú; kho nhận khóa sau tạo. Không ô giá/tiền; số tổng lượng chỉ cộng khi cùng đơn vị, chi tiết luôn theo từng dòng.

[11] Duyệt chỉ Nháp; bật “Bắt buộc người khác duyệt” thì hiện ghi chú “Người tạo đơn không được tự duyệt.”, ẩn Duyệt với người tạo (`SECOND_APPROVER_REQUIRED`). Hủy chỉ Nháp/Đã duyệt, hộp xác nhận bắt buộc lý do ≤ 500 ký tự. Sửa/duyệt/chuyển trạng thái kèm version; `PURCHASE_ORDER_NOT_EDITABLE`, `VERSION_CONFLICT`, `INVALID_TRANSITION` giữ bản nhập và yêu cầu tải lại. Hoàn tất/Đã hủy chỉ đọc.

## Nhận hàng và đóng đơn thiếu

```text
+--------------------------------------------------------------------+
| [12] DH01 - Nhận hàng vào Q.1                                    [X] |
| Sản phẩm | Còn thiếu | Số nhận | Đơn vị | Lô | Hạn dùng             |
| VT01     | 30 ống    | [2]     | Hộp    | L02| [01/11/2027]         |
|          |           |          = 20 ống                            |
| [+ Tách lô]                                   [Hủy] [Nhận hàng]   |
| Đã nhận 40/50 ống                  [Đóng đơn thiếu]                 |
+--------------------------------------------------------------------+
```

[12] Chỉ Đã duyệt/Nhận một phần; mỗi dòng hiển thị còn thiếu theo đơn vị gốc, lượng nhận theo đơn vị chọn, lô/hạn. Nhận ≥ 1 dòng dương; cho tách nhiều lô trên một dòng đơn, tổng quy đổi không vượt còn thiếu. Vượt tô dòng `RECEIVE_EXCEEDS_ORDERED` → “Số nhận vượt số đặt.”; lô đã có tự điền hạn. Gửi nhận hàng dùng khóa idempotency và khóa nút như [8]; thành công tạo phiếu Nhận hàng, cập nhật còn thiếu/trạng thái, không cộng lại khi thử lại.

[13] “Đóng đơn thiếu” chỉ Đã duyệt/Nhận một phần: xác nhận phần chưa nhận và bắt buộc lý do ≤ 500 ký tự; chuyển Hoàn tất với nhãn “Đóng thiếu”, không tự nhập phần thiếu. Nhận đủ mọi dòng tự Hoàn tất. Không đảo phiếu nhận hàng để sửa số nhận của đơn.

## Nhà cung cấp

```text
+------------------------------------------------------------------+
| [14] Nhà cung cấp                               [+ Thêm]         |
| Tên       | Người liên hệ | SĐT           | Trạng thái           |
| Đối tác A | Chị Mai       | 09xx xxx 123  | Đang dùng            |
| [Sửa] [Lưu trữ/Mở lại]                              [Xem thêm]    |
| Tên [        ] Người liên hệ [       ] SĐT [       ]              |
| Email [                 ] Ghi chú [                 ] [Lưu]     |
+------------------------------------------------------------------+
```

[14] Tên 1–200, liên hệ ≤ 100, email ≤ 200, ghi chú ≤ 1000 ký tự; SĐT kiểm định dạng E.164. Trạng thái Đang dùng/Đã lưu trữ. Mọi nút ghi chỉ `inventory.manage` `all`; Quản lý đọc danh mục, được chọn nhà cung cấp khi lập đơn. Liên hệ, SĐT, email, ghi chú **không vào nhật ký/log/audit/outbox**; SĐT che khi thiếu quyền xem đầy đủ, theo khung chung. Lưu trữ không xóa lịch sử đơn.

## Kho (trong Cài đặt kho)

```text
+--------------------------------------------------------------------+
| [15] Cài đặt kho > Danh sách kho                       [+ Tạo kho] |
| Kho          | Cơ sở | Trạng thái | Mặc định                      |
| Kho vật tư   | Q.1   | Đang dùng  | Có                            |
| Kho tổng     | —     | Đang dùng  | —                             |
| [Sửa] [Lưu trữ/Mở lại] [Đặt mặc định]                            |
| Tên [             ] Cơ sở [Q.1 v / Kho tổng]            [Lưu]    |
+--------------------------------------------------------------------+
```

[15] Chọn đặt danh sách Kho **trong tab Cài đặt kho**, không thêm tab thứ chín. Tạo/sửa/lưu trữ/mở lại cần `inventory.manage` phủ cơ sở của kho; kho tổng chỉ `all`, ẩn hoàn toàn với `branch`. Tên 1–100; cơ sở/kho tổng khóa sau tạo. “Đặt mặc định” chỉ kho cơ sở đang dùng, mỗi cơ sở một kho; thao tác trên `warehouses.is_default` theo quyền quản lý kho, không phải sửa cấu hình toàn spa.

[16] Lưu trữ xác nhận; `WAREHOUSE_NOT_EMPTY` → “Kho còn hàng, chưa lưu trữ được.”; `PURCHASE_ORDER_OPEN` → “Còn đơn đặt hàng đang mở tham chiếu sản phẩm hoặc kho này.”, dẫn đơn để hủy/đóng thiếu đúng trạng thái. Cơ sở đã ngừng hoạt động không tạo kho (`BRANCH_ARCHIVED`); kho lưu trữ không nhận phiếu (`WAREHOUSE_ARCHIVED`).

## Cảnh báo

```text
+----------------------------------------------------------------------+
| [17] Kho [Trong phạm vi v]                                          |
| Dưới mức tối thiểu: VT01 · Q.1 · Tồn 17 / Tối thiểu 20               |
| [Tạo đơn đặt hàng]                                                  |
| Sắp hết hạn/Đã hết hạn: VT01 · L01 · 15/12/2026 · Q.1                |
| [18] Phiếu cần xử lý                                                |
| Lịch hẹn | Sản phẩm | Kho | Số thiếu | Lý do                         |
| LH0123   | VT01     | Q.1 | 2 ống   | Không đủ tồn kho               |
| [Trừ lại] [Bỏ qua]                                                  |
+----------------------------------------------------------------------+
```

[17] Ba nhóm lọc theo kho được xem; mỗi mục có nhãn chữ, mã sản phẩm, kho; lô/hạn khi liên quan. “Tạo đơn đặt hàng” cần manage phủ kho: mở nháp điền kho và sản phẩm dưới mức của **kho đó**, gợi ý số thiếu tới mức tối thiểu, người dùng chọn nhà cung cấp/đơn vị trước lưu. Cảnh báo hạn theo ngưỡng 7–180 ngày; không gửi liên hệ/ghi chú trong thông báo.

[18] Phiếu cần xử lý: chỉ mã lịch, sản phẩm, lượng thiếu đơn vị gốc, kho và lý do “Không đủ tồn kho”/“Chưa có kho mặc định”; không tên khách/SĐT. Trừ lại/Bỏ qua cần `inventory.manage` phủ kho, kho null chỉ `all` thấy và xử lý. Trừ lại dùng kho mặc định hiện tại nếu ban đầu thiếu kho; `DEFAULT_WAREHOUSE_REQUIRED` → “Cần cấu hình kho mặc định cho cơ sở trước khi trừ lại.” Bỏ qua mở hộp bắt buộc lý do ≤ 500 ký tự. `PENDING_ISSUE_RESOLVED` → “Mục này đã được xử lý.” và tải lại; thiếu hàng giữ mục mở. Thông báo `inventory_alert` chỉ người manage phủ kho; kiểm lại khi gửi/mở, chỉ số đếm, không tên/liên hệ.

## Cài đặt kho

```text
+--------------------------------------------------------------------+
| [19] Cấu hình toàn spa                                             |
| Tự trừ vật tư khi hoàn thành lịch hẹn [Tắt / Bật]                   |
| Mốc bật: 02/12/2026 09:00                                           |
| Không trừ bù lịch đã hoàn thành trước mốc này                       |
| Ngưỡng sắp hết hạn [30] ngày (7–180)                                |
| Bắt buộc người khác duyệt đơn [Tắt / Bật]                           |
| Kho mặc định: Q.1 [Kho vật tư v] · Q.2 [Chưa đặt v]                  |
| [Danh sách kho]                                      [Lưu cấu hình] |
+--------------------------------------------------------------------+
```

[19] Chỉ `inventory.manage` `all` sửa cấu hình toàn spa; Quản lý đọc, phần quản lý kho cơ sở riêng theo [15]. Mặc định tự trừ Tắt, ngưỡng 30 ngày, người khác duyệt Tắt. Bật hiện `auto_deduct_enabled_at` theo giờ Việt Nam; mỗi lần tắt→bật là mốc mới và hiện nguyên câu trong hình. `EXPIRY_DAYS_INVALID` → “Ngưỡng hạn dùng từ 7 đến 180 ngày.” dưới trường; lưu kèm version, không ghi đè khi `VERSION_CONFLICT`. Kho mặc định hiển thị từ kho của từng cơ sở, thay đổi qua thao tác kho [15]; kho tổng không làm mặc định cơ sở.

## Xuất vật tư từ lịch hẹn

```text
+--------------------------------------------------------------------+
| [20] Chi tiết lịch hẹn LH0123 / Lịch của tôi                         |
| Hoàn thành · Tự trừ: Cần xử lý                    [Xuất vật tư]     |
| Xuất vật tư LH0123                                             [X] |
| Kho của cơ sở [Q.1 - Kho vật tư v]                                 |
| Vật tư định mức | Số lượng | Đơn vị gốc | Lô + Hạn dùng             |
| Tinh chất       | [2]      | Ống       | [L01 · 15/12/2026 v]       |
| [Thêm vật tư ngoài định mức] (chỉ cơ sở/toàn spa)                   |
| Tìm vật tư tiêu hao [Tên/mã v]                                     |
| Bông            | [5]      | Miếng     | [L02 · 01/11/2027 v]       |
| Không hiển thị số tồn trong lựa chọn kho/lô/sản phẩm.               |
|                                            [Hủy] [Xác nhận xuất]  |
+--------------------------------------------------------------------+
```

[20] Nút tại chi tiết lịch hẹn và “Lịch của tôi” khi gói có `inventory`, có `inventory.consume`, lịch Đã check-in/Đang làm/Hoàn thành (`checked_in`/`in_progress`/`completed`). Với `assigned` (KTV), chỉ đúng `performer_user_id` và chỉ sản phẩm trong định mức của lịch đó; không xuất cho lịch người khác. `branch` phải phủ cơ sở lịch; `all` theo phạm vi được cấp. Mọi luồng dùng kho thuộc cơ sở lịch và được quyền tiêu hao phủ, lô còn hàng chỉ số lô + hạn, **không số tồn**, không dữ liệu khách. Lượng > 0 theo đơn vị gốc; gửi idempotent như [8]. Thiếu hàng báo đúng dòng, không tiết lộ lượng tồn.

**Thêm vật tư ngoài định mức (US-INV-07):** nút cùng tên và ô tra cứu chỉ hiện với `inventory.consume` `branch` phủ cơ sở lịch hoặc `all`, kể cả khi định mức rỗng. Tra cứu gọi `GET /api/inventory/appointments/:appointmentId/consumption-options?includeExtra=true`; các tham số `q` (tên/mã, tối đa 200 ký tự), `cursor` và `limit` (mặc định 20, tối đa 50) là tùy chọn. Chỉ vật tư tiêu hao đang dùng ngoài định mức xuất hiện. Kết quả và lô chỉ có tên/mã/đơn vị/lô/hạn, không số tồn hay dữ liệu khách. Người chỉ có `assigned` không thấy nút/ô tra cứu và không được nạp danh mục ngoài định mức; quyền đọc hoặc grant ở cơ sở khác không mở rộng phạm vi. Server kiểm lại quyền/phạm vi lịch khi tra cứu và khi gửi. Gửi phiếu bằng `POST /api/inventory/appointments/:appointmentId/consumption`, header `Idempotency-Key` và body `{ warehouseId, lines: [{ productId, enteredUnit, enteredQuantity, lotCode?, expiryDate? }] }`; lịch được xác định từ URL. Giữ khóa nút/thử lại cùng khóa theo [8].

[21] Trạng thái tự trừ: `deducted` → “Đã trừ theo định mức”; `pending` → “Cần xử lý”; `none` → “Chưa ghi nhận tự trừ”; `off` không hiện dòng. Hiện trạng thái trước khi xuất bổ sung để tránh hiểu nhầm là thay thế tự trừ. `APPOINTMENT_NOT_IN_SERVICE` → “Lịch hẹn chưa check-in hoặc đã đóng.”; `PRODUCT_NOT_IN_NORM` → “Sản phẩm không có trong định mức dịch vụ.” cho `assigned` chọn ngoài định mức; lịch/kho ngoài phạm vi → 404.

## Tổng quan

```text
+------------------------------------------------------------+
| [22] Lưu ý hôm nay                                         |
| N sản phẩm dưới tồn tối thiểu           [Xem cảnh báo]      |
| N lô sắp hết hạn                        [Xem cảnh báo]      |
+------------------------------------------------------------+
```

[22] Bổ sung vào khối “Lưu ý hôm nay” theo `Dashboard.tsx`; chỉ khi gói có kho và có `inventory.view` hoặc `inventory.manage`. `inventory.lowStock`, `inventory.expiring` do server đếm theo phạm vi kho, liên kết `/kho/canh-bao` với nhóm tương ứng. Không quyền thì ẩn cả hai dòng và không có hai khóa dữ liệu, không hiển thị 0 thay cho thiếu quyền. KTV/Sale không thấy số đếm.

## Mobile 390 px

```text
+--------------------------------------+
| [23] Sản phẩm & kho                  |
| [Sản phẩm] [Định mức] [Tồn] →        |
| Tìm tên/mã [             ] [Lọc]     |
| VT01 · Tinh chất                     |
| Nhóm Da · Tiêu hao · Gốc: Ống        |
| Tồn phạm vi: 17 · Sắp hết hàng       |
| [Chi tiết]                [Xem thêm] |
+--------------------------------------+
| Phiếu: Nhập kho                      |
| Kho [Q.1 v]                          |
| Dòng 1 · Sản phẩm [VT01 v]           |
| Đơn vị [Hộp v] · Lượng [5]           |
| = 50 ống · Lô [L01]                  |
| Hạn [01/11/2027]                     |
| [+ Thêm dòng]                        |
| [Hủy]                 [Ghi phiếu]    |
+--------------------------------------+
```

[23] Tab cuộn ngang, nhãn đầy đủ khi có chỗ; bảng mọi tab thành thẻ, nhãn cột lặp trên thẻ; bộ lọc trong sheet. Form phiếu/đơn một cột, từng dòng sản phẩm là nhóm có nút xóa; nút thêm dòng và hành động dễ chạm ≥ 44 px, hành động dính đáy, chừa safe-area. Không cuộn ngang nội dung ngoài thanh tab.

```text
+--------------------------------------+
| [24] ── Xuất vật tư LH0123       [X] |
| Kho [Q.1 - Kho vật tư v]             |
| Đã trừ theo định mức                 |
| Tinh chất · Lượng [2] ống            |
| Lô [L01 · 15/12/2026 v]              |
| [Thêm vật tư ngoài định mức]         |
| Vật tư [Tìm tên/mã tiêu hao v]       |
| Bông · Lượng [5] miếng               |
| Lô [L02 · 01/11/2027 v]              |
| Không hiện số tồn                    |
| [Hủy]               [Xác nhận xuất]  |
+--------------------------------------+
```

[24] Mobile: Xuất vật tư là bottom sheet theo `app-shell.md` (cao tối đa 92 dvh, kéo/✕/Esc đóng, bẫy focus, trả focus); từ Lịch của tôi không cần vào `/kho`. Nút “Thêm vật tư ngoài định mức” cùng ô tra cứu/dòng bổ sung chỉ hiện cho `inventory.consume` `branch/all` theo [20]; `assigned` chỉ có các dòng định mức. Trạng thái mẫu “Đã trừ theo định mức” vẫn cho biết đây là lần xuất bổ sung. Khi đang gửi khóa nút; lỗi hiện cạnh vật tư và được đọc bởi trình đọc màn hình.

## Trạng thái rỗng, lỗi, quyền

[25] Đang tải: khung xương đúng tab/thẻ, nút ghi vô hiệu; không nháy dữ liệu ngoài quyền. Tải lỗi: “Không tải được dữ liệu. [Thử lại]”, giữ bộ lọc. Rỗng từng tab: “Chưa có sản phẩm”, “Chưa có định mức cho dịch vụ”, “Chưa có tồn kho”, “Chưa có phiếu kho”, “Chưa có đơn đặt hàng”, “Chưa có nhà cung cấp”, “Không có cảnh báo”, “Chưa có kho” (Cài đặt dùng giá trị mặc định); chỉ hiện nút tạo theo quyền. Lọc rỗng: “Không có kết quả phù hợp. [Xóa bộ lọc]”.

[26] `INVENTORY_DISABLED` (403): menu ẩn; vào URL → “Gói hiện tại chưa có tính năng kho.” Thiếu quyền chức năng → 403 “Bạn không có quyền thực hiện thao tác này.”; ngoài phạm vi/tenant khác → 404 “Không tìm thấy dữ liệu.”, cùng cách hiển thị, không tiết lộ bản ghi tồn tại. Menu xét gói + ít nhất một quyền `inventory.view|manage|consume`, nhưng chỉ `consume` (KTV) thì **không hiện menu**, chỉ nút lịch hẹn theo [20]. Server luôn kiểm lại quyền/phạm vi, UI không thay thế kiểm quyền.

| Vai trò mặc định | Sản phẩm | Định mức | Tồn | Phiếu | Đơn đặt hàng | NCC | Cảnh báo | Cài đặt kho |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Chủ sở hữu | Đọc/ghi | Đọc/ghi | Đọc/ghi | Đọc/ghi | Đọc/ghi | Đọc/ghi | Đọc/xử lý | Đọc/ghi |
| Quản lý | Chỉ đọc | Chỉ đọc | Đọc/ghi cơ sở | Đọc/ghi cơ sở | Đọc/ghi cơ sở | Chỉ đọc | Đọc/xử lý cơ sở | Đọc; sửa kho cơ sở [15] |
| Bác sỹ | Chỉ đọc | Ẩn | Chỉ đọc | Chỉ đọc | Ẩn | Ẩn | Chỉ đọc | Ẩn |
| Sale | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn |
| KTV | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn | Ẩn; chỉ nút lịch hẹn |

[27] Ma trận là điều hướng vai trò mặc định theo phase, không thay hợp đồng API: quyền `view/manage` hiện cho đọc mọi danh mục ở §7.10; vai trò tùy chỉnh xét quyền thực tế. Chủ sở hữu `all`; Quản lý `branch` mọi tab, kho tổng ẩn, danh mục chung/cấu hình toàn spa chỉ đọc. Bác sỹ điều hướng bốn tab theo yêu cầu S8-01c; §7.10 không cấm `inventory.view` gọi API đọc Định mức/Đơn/NCC/Cài đặt, nên ẩn tab không phải rào bảo mật. KTV chỉ quyền `consume` không có quyền lấy danh sách tồn.

[28] Lỗi còn lại dùng nguyên câu §7.11 tại trường/dòng tương ứng: `PRODUCT_ARCHIVED` “Sản phẩm đã lưu trữ.”; `QUANTITY_INVALID` “Số lượng không hợp lệ.”; `TRANSFER_SAME_WAREHOUSE` “Kho nhận phải khác kho xuất.” Không làm mất form khi lỗi; lỗi phiên đăng nhập về luồng đăng nhập chung. Kho không phụ thuộc phiên Zalo; phiên rớt vẫn dùng kho, thanh cảnh báo chung theo app shell.

Đối chiếu ảnh S8-18: `kho-san-pham` → [2]–[3]; `kho-ton` → [5]; `kho-phieu` → [6]–[9]; `kho-dinh-muc` → [4]; `kho-don-dat-hang` → [10]–[13]; `kho-canh-bao` → [17]–[18]; `lich-hen-xuat-vat-tu` → [20]–[21], [24].
