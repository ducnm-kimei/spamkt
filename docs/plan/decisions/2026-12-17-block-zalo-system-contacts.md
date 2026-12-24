# Chặn tài khoản hệ thống của Zalo (17/12/2026)

**Vấn đề.** Tài khoản hệ thống "Zalo" (gửi "Đăng nhập Zalo trên máy tính thành công") nằm trong danh sách bạn bè nên đồng bộ bạn bè (S15-15e) biến nó thành khách hàng và mở hộp chat; campaign và tin hệ thống có thể gửi vào đó. Quan sát ở `doctorp` và `demospa`.

**Quyết định (chủ dự án, 17/12/2026).** Loại khỏi toàn hệ thống, mọi spa, từ nay về sau: không thành khách, không có hộp chat, không bao giờ nhận tin (chat tay, tin hệ thống, campaign).

**Khóa nhận diện: `globalId`.** Mỗi tài khoản Zalo thấy tài khoản hệ thống bằng một `uid` khác nhau, nhưng `globalId` giống hệt (`SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80` ở cả hai tenant). Không nhận diện theo tên hay nội dung tin (khách thật đặt tên "Zalo" cũng khớp). Danh sách là hằng số `PLATFORM_BLOCKED_GLOBAL_IDS` (`packages/shared/src/blocked-contacts.ts`); thêm mục là thay đổi code có chủ đích, không phải dữ liệu tenant, nên không cần bảng toàn hệ thống mới hay ngoại lệ RLS.

**Các điểm chặn** (`apps/api/src/modules/channel/blocked-contacts.ts`):

1. Đồng bộ bạn bè không tạo khách từ liên hệ có `globalId` bị chặn (`contact-sweep.ts`).
2. Nhận tin 1-1 từ liên hệ/khách bị chặn: không tạo khách, hội thoại, tin; dòng thô vẫn ở `channel_events_raw` (bất biến 4), echo tin gửi đi vẫn ghép (`message-ingest.ts`).
3. Mọi đường ghi tin gửi đi (`writeQueued`: chat tay, hệ thống, campaign): hội thoại bị chặn là 404 với nhân viên, `not_found` với tin hệ thống.
4. Campaign: khách bị chặn không vào đối tượng (`matchingCustomerIds`, xem trước) và người nhận đã đăng ký bị bỏ qua `opted_out` lúc gửi (`campaign-send.repository.ts`).

**Bổ sung (chủ dự án, 24/12/2026): tin quảng cáo và tin hệ thống không hiện trong danh sách.**

5. Danh sách chặn thêm 7 trang (Official Account) thấy ở `demospa`: Báo Mới, Thời Tiết, Golden Gate Rewards, HaoChi Dimsum Taipei, Nhà Thuốc Long Châu, VIB trên Zalo, Highlands Coffee. `globalId` của mỗi trang giống nhau ở mọi tài khoản Zalo của spa.
6. Hội thoại và khách đã tạo trước khi chặn được giữ trong DB nhưng ẩn khỏi mọi danh sách, chi tiết, số đếm trên dashboard và báo cáo phản hồi, file xuất khách, import ghép khách, đối tượng campaign; mọi thao tác ghi trả 404, kể cả với Chủ sở hữu. Chỉ ẩn hồ sơ do hệ thống tự tạo và chỉ là trang đó: hồ sơ đã được nhân viên sửa hoặc gộp, có SĐT, có lịch hẹn hay có `globalId` của người khác thì không bao giờ bị ẩn và tin của họ vẫn được lưu (bất biến 4). Không xóa dữ liệu: script dọn cũ đã bỏ.
7. Người lạ nhắn tin đầu tiên: nếu hồ sơ Zalo đi kèm đã có `globalId` bị chặn thì chặn ngay, không tạo hồ sơ tạm.
8. Thẻ do Zalo tự tạo (`chat.ecard` mà mọi hành động là `action.open.sendsticker`: sinh nhật, kết bạn mới) chỉ lưu ở `channel_events_raw`: không mở hội thoại, không tính chưa đọc, không push. Thẻ do người tạo (nhắc hẹn) vẫn vào hội thoại như cũ.

Chưa làm: tự nhận ra trang mới qua trường `oaInfo` của hồ sơ Zalo (cần kiểm với dữ liệu thật); các hội thoại cũ chỉ có thẻ tự động vẫn hiện.

**Giới hạn đã biết.** Người gửi hệ thống không nằm trong danh sách bạn bè và chưa có `globalId` khi tin đầu tới vẫn tạo hồ sơ tạm trước khi tra hồ sơ; từ lúc có `globalId` thì mọi đường gửi đều bị chặn. Hai tài khoản hệ thống hiện biết cùng là bạn bè nên không rơi vào trường hợp này.
