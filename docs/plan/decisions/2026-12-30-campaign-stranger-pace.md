# Quyết định 30/12/2026: tách nhịp gửi campaign cho người lạ và khách đã kết bạn

Chủ dự án yêu cầu: người chưa kết bạn với Zalo gửi nhận **1 tin mỗi 5 phút**; khách đã kết bạn giữ nhịp hiện tại; tổng 150 tin campaign/giờ mỗi tài khoản, phần còn lại sau người lạ dành cho khách đã kết bạn.

**Lý do:** Zalo từ chối tin gửi dồn cho người lạ bằng mã `127` (`CHATTABLE_RESULT_SPAM_BY_SPEED` trong mã nguồn Zalo Web). Campaign 26–30/12/2026: khách đã kết bạn lỗi khoảng 2%, người lạ khoảng 91%, thường chỉ tin đầu tiên của mỗi đợt đi được. Mã `122` (`CHATTABLE_RESULT_NOT_ALLOW_STRANGER`) là người nhận chặn người lạ, nhịp gửi không sửa được.

| Nhóm                          | Hạn mức mỗi tài khoản Zalo                                                   |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Người lạ (`UNFRIENDED_LIMIT`) | cách nhau ≥ 5 phút, tối đa 12 tin/giờ                                        |
| Đã kết bạn (`FRIEND_LIMIT`)   | 138 tin/giờ (150 − 12), giãn cách ≥ 2 giây + ngẫu nhiên < 1 giây như mọi tin |

Cách làm:

- "Đã kết bạn" = liên hệ `channel_contacts` của **đúng tài khoản gửi** có `is_friend`, chưa `gone_at`. Mọi trường hợp khác (chưa rõ, chưa đồng bộ, bạn của tài khoản khác) tính là người lạ. Thay Q-49 (b).
- 12 suất của người lạ luôn được giữ riêng: khách đã kết bạn không dùng hết 150 tin đầu giờ rồi làm người lạ mất lượt.
- Vòng nạp đọc hai nhóm riêng, người lạ đang chờ lượt không chặn khách đã kết bạn. Redis kiểm lại nhịp 5 phút ngay trước khi gửi, nên tin dồn trong hàng đợi không đi sát nhau.
- Áp dụng cho mọi loại campaign. Tin chat tay, nhắc lịch không đổi.

Con số 5 phút là lựa chọn của chủ dự án, ngưỡng thật của Zalo chưa đo (Q-01).

## Gửi lại khi chạy tiếp (chủ dự án, 30/12/2026)

Bấm **Tiếp tục** một campaign gửi một lần thì người nhận chưa tới (tin không rõ kết quả, hoặc lỗi tạm thời) được gửi lại **trước**, rồi mới tới người chưa gửi. Vẫn theo nhịp và hạn mức ở trên.

- Mỗi người chỉ được gửi lại **một lần**: tin không rõ kết quả vẫn có thể đã tới.
- Bỏ qua người chặn tin người lạ (mã 122) và các mã Zalo sẽ từ chối lại, người đã trả lời hoặc đã đặt lịch qua link của tin đó, hội thoại đã có tin sau tin lỗi, và tin có dấu hiệu đã tới (có ID Zalo). Mã 127 (gửi quá nhanh) được gửi lại.
- Tin cũ giữ nguyên trong hội thoại làm lịch sử; không xóa. Số đếm của báo cáo tính theo lần gửi mới nhất.
- Ngay trước khi gửi lại, kiểm lại tin đầu: đã được xác nhận muộn hoặc hội thoại đã có tin mới thì thôi. Tin đầu vẫn tính vào giới hạn tin mỗi khách trong 7 ngày.
- Đổi tệp khách thì người của tệp cũ không được gửi lại.
- Lần thử lại tự động của tin gửi cho người lạ cũng phải chờ đủ 5 phút, tối đa 2 giờ kể từ lần gửi đầu.
- Chi tiết: `erd.md` quyết định 111.
