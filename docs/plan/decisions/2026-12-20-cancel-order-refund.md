# Quyết định 20/12/2026: Chọn hoàn tiền khi hủy đơn

Chủ dự án chốt trong phiên chat 20/12/2026: khi hủy một đơn đã thu tiền, người có quyền
`customer.payment` được chủ động chọn hoàn tiền ngay trong hộp thoại hủy đơn để không phải đảo thu
thủ công sau đó.

- **UI:** hộp thoại Hủy đơn trong hồ sơ khách hiện checkbox “Hoàn lại {amount} đã thu cho khách” khi
  đơn có khoản thu gắn đơn chưa bị đảo và người dùng có `customer.payment`; mặc định bật. Bỏ chọn thì
  hủy đơn giữ nguyên khoản thu như cũ. Người thiếu `customer.payment` chỉ thấy cảnh báo đơn đã thu
  tiền và không được tự hoàn. Khoản thu trả chung (`order_id` null) không tự hoàn.
- **API:** `POST /customers/:id/orders/:oid/cancel` nhận thêm `reversePayments?: boolean` (mặc định
  `false`). Khi `true`, trong **cùng transaction** với hủy đơn và đảo phiếu xuất kho (nếu đơn có sản
  phẩm), tạo một bản ghi `reversal` cho từng phiếu `payment` gắn đơn chưa bị đảo; lý do hủy trùng
  yêu cầu 1–300 ký tự được dùng làm lý do đảo. Cần `customer.payment` và phạm vi ghi trên cơ sở của
  từng phiếu thu; bất kỳ lỗi nào (thiếu quyền, ngoài phạm vi, tồn kho, audit…) đều rollback toàn bộ.
- **Bất biến giữ nguyên:** sổ thu vẫn append-only (T2), không xoá/sửa phiếu thu; doanh thu vẫn
  cash-basis (T4) nên giảm vào ngày đảo thu. Đảo thu hiện vẫn đảo toàn bộ phiếu gốc cùng phương
  thức/cơ sở; chưa hỗ trợ hoàn một phần hay hoàn khác phương thức/cơ sở.
