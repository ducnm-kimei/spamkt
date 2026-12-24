# Điều khoản sử dụng và bảo vệ dữ liệu cá nhân của app khách hàng

Phiên bản chính thức `2026-12-19` · Trạng thái: **bản chính thức chờ chủ dự án/pháp lý review trước khi công bố** · Nguồn nội dung: `packages/shared/src/customer-app-terms.ts` (dùng chung cho quản trị và app khách). Bản nháp cũ `draft-1` vẫn được giữ trong bundle để các spa đã công bố bản nháp tiếp tục hiển thị cho đến khi công bố bản mới; `docs/plan/customer-app-terms-draft.md` là bản lưu lịch sử.

> **Lưu ý pháp lý:** Tài liệu này được soạn thảo để review nội bộ, không phải tư vấn pháp lý. Chủ dự án/pháp lý cần rà soát thông tin liên hệ thật của spa và quy trình vận hành thực tế trước khi bấm **Công bố bản hiện tại** cho spa thật.

## Căn cứ pháp lý tham khảo (tra cứu trên internet, 19/12/2026)

- **Luật Bảo vệ dữ liệu cá nhân số 91/2025/QH15** (hiệu lực 01/01/2026), Công báo số 971 + 972 ngày 24/7/2025:
  - [Toàn văn trên Công báo](https://congbaocdn.chinhphu.vn/CongBaoCP/VanBan/2025/6/45578/57730-1-2025971-97291-2025-qh15.pdf) · [trang văn bản](https://congbao.chinhphu.vn/van-ban/luat-so-91-2025-qh15-45578.htm) · [CSDL quốc gia VBPL](https://vbpl.vn/van-ban/chi-tiet/179252)
  - Các điều dùng khi soạn: Điều 2 (dữ liệu cá nhân, dữ liệu cá nhân nhạy cảm), Điều 3 (nguyên tắc), Điều 4 (quyền/nghĩa vụ chủ thể dữ liệu), Điều 9 (điều kiện và nguyên tắc đồng ý), Điều 10 (rút lại sự đồng ý/hạn chế xử lý), Điều 14 (xóa, hủy, khử nhận dạng), Điều 20 (chuyển dữ liệu xuyên biên giới), Điều 23 (thông báo vi phạm), Điều 24 (dữ liệu của trẻ em/người cần giám hộ), Điều 37 (trách nhiệm bên kiểm soát).
- **Nghị định số 356/2025/NĐ-CP** quy định chi tiết một số điều và biện pháp thi hành Luật Bảo vệ dữ liệu cá nhân (hiệu lực 01/01/2026, thay thế Nghị định 13/2023/NĐ-CP đã hết hiệu lực):
  - [Toàn văn trên Công báo số 18](https://congbaocdn.chinhphu.vn/180507251028987904/2026/1/17/356signed-1768638052103952849513.pdf) · [trang văn bản](https://congbao.chinhphu.vn/van-ban/nghi-dinh-so-356-2025-nd-cp-468371.htm) · [CSDL quốc gia VBPL](https://vbpl.vn/van-ban/chi-tiet/nghi-dinh-so-356-2025-nd-cp-quy-dinh-chi-tiet-mot-so-dieu-va-bien-phap-thi-hanh-luat-bao-ve-du-lieu-ca-nhan--187276)
  - Các điều dùng khi soạn: Điều 3–4 (danh mục dữ liệu cơ bản/nhạy cảm; tình trạng sức khỏe là dữ liệu nhạy cảm), Điều 5 (thời hạn phản hồi/thực hiện yêu cầu quyền chủ thể dữ liệu), Điều 6 (phương thức đồng ý kiểm chứng được, lưu bằng chứng, không mặc định đồng ý, thông báo dữ liệu nhạy cảm).
- **Luật Bảo vệ quyền lợi người tiêu dùng số 19/2023/QH15** (hiệu lực 01/7/2024; văn bản hợp nhất mới nhất 2026):
  - [Văn bản hợp nhất số 180/2026/VBHN-LQ-VPQH ngày 11/12/2026](https://datafiles.chinhphu.vn/cpp/files/vbpq/2026/12/180-vbhn-vpqh.signed.pdf) · [luật gốc trên VBPL](https://vbpl.vn/van-ban/chi-tiet/luat-bao-ve-quyen-loi-nguoi-tieu-dung-so-19-2023-qh15--161263)
  - Các điều dùng khi soạn: Điều 23 (ngôn ngữ tiếng Việt, nội dung rõ ràng, thông tin các bên, quyền/nghĩa vụ, trách nhiệm bảo vệ thông tin, giải quyết tranh chấp), Điều 24 (giải thích hợp đồng/điều kiện giao dịch chung theo hướng có lợi cho người tiêu dùng), Điều 25–27 (điều khoản không được phép, công khai điều kiện giao dịch chung trước khi giao dịch).
- **Luật Trẻ em số 102/2016/QH13** (trẻ em là người dưới 16 tuổi): dùng khi soạn điều 15 về người dưới 16 tuổi.

## Nội dung phiên bản `2026-12-19` (18 điều)

1. Chấp nhận điều khoản.
2. Bên cung cấp và liên hệ.
3. Tài khoản và bảo mật.
4. Liên kết hồ sơ khách.
5. Dịch vụ trên app.
6. Thông báo qua Zalo và thiết bị.
7. Dữ liệu cá nhân được thu thập.
8. Mục đích và căn cứ xử lý.
9. Cách thức xử lý và bảo mật.
10. Chia sẻ dữ liệu.
11. Lưu trữ tại Việt Nam và chuyển dữ liệu xuyên biên giới.
12. Thời gian lưu trữ, xóa và hủy.
13. Quyền của bạn.
14. Dữ liệu da và sức khỏe.
15. Trẻ em và người cần giám hộ.
16. Trách nhiệm của `[Tên spa]` và giới hạn.
17. Hành vi bị cấm và chấm dứt.
18. Thay đổi điều khoản, sở hữu trí tuệ và giải quyết tranh chấp.

Nội dung đầy đủ nằm trong `packages/shared/src/customer-app-terms.ts`, được hiển thị nguyên văn ở `/khach/dieu-khoan` và khối xem trước trong Cài đặt → App khách hàng.

## Điểm chủ dự án/pháp lý cần xác nhận trước khi công bố

- **Thông tin liên hệ:** điều 2 tham chiếu tên, địa chỉ, số điện thoại/Zalo công bố tại mục Cơ sở của app và tại quầy. Điều kiện bắt buộc trước khi công bố cho spa thật: spa cần công bố đủ tối thiểu một cơ sở có địa chỉ và số điện thoại/Zalo công khai, hoặc bổ sung đầu mối liên hệ dữ liệu cá nhân cụ thể vào mục Cơ sở (các trường này trong API hiện đều có thể để trống).
- **Thời hạn lưu trữ thực tế:** điều 12 nêu nguyên tắc lưu đến khi xóa/hết mục đích và các ngoại lệ pháp luật (chứng từ kế toán, hồ sơ dịch vụ, audit, tranh chấp, backup ngắn hạn). Cần đối chiếu quy trình lưu/xóa thực tế của spa và thời hạn pháp luật chuyên ngành (nếu có) trước khi áp dụng.
- **Chuyển dữ liệu xuyên biên giới:** điều 11 thừa nhận một số dịch vụ hạ tầng mạng/bảo mật/lưu trữ/thông báo đẩy/Zalo có thể xử lý ngoài Việt Nam. Cần rà soát nhà cung cấp thực tế (kể cả CDN/proxy/tunnel), lập hồ sơ đánh giá tác động chuyển dữ liệu và thực hiện thủ tục trước khi áp dụng cho spa thật nếu có chuyển xuyên biên giới.
- **Đồng ý cho dữ liệu da/sức khỏe:** điều 8, 14 nêu hai sự đồng ý riêng: đồng ý lưu dữ liệu da do spa ghi nhận tại cơ sở (`clinical_data`, method `staff_attested`) và đồng ý xem dữ liệu trong app (`portal_clinical_view`, method `customer_app`). Khách chỉ tự rút đồng ý xem trong mục Tài khoản (`ConsentRow`); rút đồng ý lưu dữ liệu da thì liên hệ spa. Không gộp đồng ý này vào ô điều khoản đăng ký; nếu muốn khách tự rút cả `clinical_data`, cần bổ sung luồng sản phẩm trước khi công bố.
- **Trẻ em dưới 16 tuổi:** app hiện chưa có bước xác minh tuổi. Nếu spa khai thác khách dưới 16 tuổi, cần quy trình đồng ý của cha/mẹ/người đại diện theo điều 15 và Điều 24 Luật 91/2025/QH15 trước khi xử lý; nếu không, cần cân nhắc giới hạn độ tuổi/ từ chối đăng ký.
- **Đồng ý lại khi đổi phiên bản:** app lưu thời điểm + phiên bản điều khoản khi đăng ký; hiện chưa có luồng buộc khách đã đăng ký đồng ý lại khi chủ spa công bố phiên bản mới. Trước khi thay đổi bản chất mục đích xử lý, cần thông báo và xin lại sự đồng ý cho khách hiện hữu (yêu cầu của Điều 9 Luật 91/2025/QH15); câu chữ điều 18 thể hiện cam kết này.
- **Quảng cáo/tiếp thị:** điều 6 nêu chưa gửi quảng cáo/khuyến mại qua app nếu chưa có đồng ý riêng. Nếu sau này bật campaign qua app, cần tách mục đích, cơ chế đồng ý/từ chối riêng và cập nhật điều khoản/phiên bản mới.
- **Dữ liệu thực tế:** điều 7 đã nêu IP, thiết bị/trình duyệt, nhật ký đăng nhập, bảo mật, audit, ghi chú đặt lịch, mã thiết bị push; vẫn cần rà lại với log thực tế của spa trước khi công bố.

## Ghi chú triển khai

- `CUSTOMER_APP_TERMS_CURRENT_VERSION = '2026-12-19'`; khối quản trị hiện preview bản chính thức (không còn banner nháp) và cho Owner bấm **Công bố bản hiện tại** để chuyển `portal_settings.terms_version` từ `draft-1` (nếu đang công bố) sang `2026-12-19`.
- `draft-1` vẫn nằm trong `CUSTOMER_APP_TERMS` để spa đang công bố bản nháp không bị rơi vào trạng thái “chưa sẵn sàng” trước khi Owner bấm công bố bản mới.
- `withSpaName` thay mọi `[Tên spa]` bằng `portal_settings.display_name` của tenant; test bảo đảm không còn chuỗi `[Tên spa]` sau khi render.
- Sau khi merge và deploy, Owner vào Cài đặt → App khách hàng → **Công bố bản hiện tại**, kiểm `portal_settings.terms_version = '2026-12-19'` và audit `portal.settings_changed`; nếu chưa được pháp lý duyệt thì giữ nguyên trạng thái hiện tại/ngừng công bố.
