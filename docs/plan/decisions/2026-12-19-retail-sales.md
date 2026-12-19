# Đề xuất 19/12/2026: Bán lẻ tại quầy, menu "Bán lẻ", import sản phẩm và tồn đầu kỳ

**Trạng thái: chủ dự án đã chốt 19/12/2026** (R2 thêm giá vốn theo lô; R7 chuyển kho và mã lô Q-95 đã xác nhận cùng ngày). Yêu cầu gốc từ chủ dự án (19/12/2026, phiên chat): (1) bán được sản phẩm, có menu riêng để tạo đơn nhanh mà không phải mở từng hồ sơ khách; (2) import danh sách sản phẩm và tồn kho ban đầu. Khi chủ dự án chốt, đổi cột "Đề xuất" thành "Đã chốt" và ghi ngày; câu hỏi vẫn nằm ở `open-questions.md` (Q-89…Q-94).

**Mở lại:** T1 ([2026-12-16](2026-12-16-customer-orders-payments.md)) loại "bán sản phẩm tại quầy" khỏi S19; Q-74 và Q-77 loại bán hàng và giá khỏi S8; brief §1 ghi POS ngoài Phase 1. Đề xuất này chỉ mở lại **bán sản phẩm retail qua đơn và sổ thu đã có**, không thêm POS đầy đủ, thanh toán online, hoa hồng hay kế toán.

| Mã | Điểm cần chốt | Đề xuất |
| --- | --- | --- |
| R1 | Có đưa bán lẻ vào Phase 1 (sprint S25) không | **Chốt:** có. Dùng lại đơn (S19) + sổ thu + sổ kho (S8); không POS riêng. |
| R2 | Giá sản phẩm | **Chốt:** `sale_price_vnd` (giá niêm yết, chỉnh được lúc bán, snapshot trên dòng đơn) **và giá vốn theo lô** (`unit_cost_vnd` ở dòng nhập, chuyển kho giữ giá vốn; dòng đơn lưu `cost_total_vnd` chụp lúc bán) để báo cáo lãi gộp đơn giản. Quyền xem giá vốn riêng. FIFO toàn kho vẫn Phase 2. |
| R3 | Khách cho đơn bán lẻ | **Chốt:** bắt buộc có hồ sơ khách (khớp FK `customer_orders.customer_id` và nguyên tắc "chỉ khách trong CRM"); menu có tìm khách và "Thêm khách nhanh" (tên + SĐT). Không có khách vãng lai ẩn danh. |
| R4 | Thiếu tồn khi bán | **Chốt:** từ chối cả đơn, báo sản phẩm thiếu (Q-73 (a): tồn không âm). |
| R5 | Tồn đầu kỳ | **Chốt:** import tạo phiếu nhập `receipt` "Tồn đầu kỳ" mỗi kho, không ghi thẳng `stock_balances` (bất biến 9). |
| R6 | Gói dịch vụ | **Chốt:** làm luôn trong S25-07: chọn gói mẫu khi gán liệu trình (`catalog_package_id` hiện chưa ai ghi) + gói mẫu vào giỏ menu Bán lẻ. Bán gói qua đơn đã có từ S20-03. Ảnh dịch vụ lẻ để sprint sau. |
| R7 | Chuyển kho khi cơ sở khác còn hàng | **Chốt (19/12/2026):** không làm cơ chế mới; phiếu chuyển kho đã có từ S8. Bán thiếu hàng ở kho mặc định thì từ chối và gợi ý các kho khác còn hàng để chuyển trước. Không tự chuyển ngầm, không bán từ kho cơ sở khác. |
| R8 | Mã lô và giá vốn lô (Q-95) | **Chốt (19/12/2026):** một lô = một giá vốn bất biến, không bình quân. Để trống mã lô thì tự sinh `NB-<yymmdd>-<stt>`; mã nhà sản xuất nhận nguyên (cấm tiền tố `NB-`); nhập vào mã đã có: cùng giá và hạn dùng thì gộp, khác thì tách lô con `<mã>#2` (cột `supplier_lot_code` giữ mã gốc). Lô cũ không có giá vốn thì để trống và báo riêng. |
