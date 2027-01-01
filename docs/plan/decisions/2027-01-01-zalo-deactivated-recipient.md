# Quyết định 01/01/2027: bỏ qua người nhận đã vô hiệu hóa Zalo

Chủ dự án yêu cầu: dùng trạng thái tài khoản Zalo để loại người không nhận được tin khỏi campaign.

**Hiện tượng:** campaign tiếp tục lúc 14:55 có 9/10 tin trả mã `126` và tự tạm dừng. 9 người đều vẫn là bạn (`isFr = 1`).

**Bằng chứng** (`getUserInfo` trên phiên đang chạy, 01/01/2027, không gửi tin):

| Nhóm | Số người | `accountStatus` | `isValid` | `isActive` |
| --- | --- | --- | --- | --- |
| Lỗi 126 | 9 | 3 | 0 | 0 |
| Đã nhận tin campaign | 10 | 0 | 1 | 1 |
| Vừa nhắn đến | 10 | 0 | 1 | 1 |

Mã nguồn Zalo Web đặt tên `126` là `CHATTABLE_RESULT_DEACTIVATE_USER`. Zalo không công bố nghĩa của `accountStatus`.

**Quyết định:**

- Đồng bộ danh bạ lưu `accountStatus` (`channel_contacts.account_status`). Liên hệ còn là bạn có giá trị `3` thì campaign bỏ qua với lý do `zalo_account_disabled`.
- Mã `126` là `invalid_recipient` (không gửi lại) và không tính vào tỉ lệ tự tạm dừng.

**Giới hạn và chỗ lệch quy tắc:**

- `send-failure.ts` yêu cầu bằng chứng từ tài khoản Zalo thử nghiệm trước khi thêm mã từ chối. Ở đây bằng chứng là quan sát trên production ở trên, chủ dự án đồng ý ngày 01/01/2027.
- Chỉ liên hệ có trong danh sách bạn mới có `account_status`. Người lạ vẫn chỉ được nhận ra sau khi gửi lỗi `126`.
- `accountStatus` trong danh sách bạn (`getAllFriends`) theo kiểu dữ liệu của zca-js 2.2.0; giá trị `3` mới được quan sát qua `getUserInfo`. Kiểm lại sau lần đồng bộ danh bạ đầu tiên sau khi triển khai.
