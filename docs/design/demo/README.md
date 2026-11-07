# spamkt — Demo Lavender Spa & Clinic

Ứng dụng demo bán hàng dùng React 18, TypeScript, Vite 6, Tailwind v4, HashRouter và Recharts. Giao diện tiếng Việt, ngày `dd/MM/yyyy`, tiền VND và múi giờ Việt Nam. Có bố cục PC, thanh điều hướng điện thoại, bottom sheet, dark mode theo hệ thống và biểu tượng cài lên màn hình chính.

**Toàn bộ dữ liệu là giả.** Không backend, không API, không kết nối Zalo, không ảnh/font bên ngoài, không thanh toán hoặc Web Push thật. Thông báo, QR, ảnh da và trạng thái gửi đều được mô phỏng trên thiết bị. Không nhập dữ liệu cá nhân thật. Phân quyền ở đây minh họa trải nghiệm giao diện; không thay thế xác thực, RLS hoặc kiểm quyền phía server của sản phẩm thật.

## Chạy trong Docker

Chạy các lệnh dưới đây tại thư mục `demo/`. Không cần `npm install`; dùng nguyên `node_modules` có sẵn. Các binary hiện có là **Linux ARM64 musl**, tương ứng image Alpine ARM64. Image cần có sẵn nếu máy không có mạng.

```sh
docker run --rm -it --platform linux/arm64 \
  -p 5173:5173 -v "$PWD:/app" -w /app \
  node:24-alpine npm run dev -- --host 0.0.0.0
```

Mở `http://localhost:5173`. Để xem trên điện thoại cùng Wi-Fi, mở `http://<IP-máy-chạy-Docker>:5173` (cần cho phép cổng 5173 trên máy). Không có yêu cầu domain hoặc backend. Dev server có kết nối HMR nội bộ; mã nghiệp vụ không thực hiện yêu cầu mạng.

Build và kiểm tra trong Docker:

```sh
docker run --rm --platform linux/arm64 \
  -v "$PWD:/app" -w /app node:24-alpine \
  sh -c 'node node_modules/typescript/bin/tsc -p tsconfig.json && node scripts/verify.mjs && npm run build'
```

Xem bản build:

```sh
docker run --rm -it --platform linux/arm64 \
  -p 4173:4173 -v "$PWD:/app" -w /app \
  node:24-alpine npm run preview -- --host 0.0.0.0
```

Có thể đưa toàn bộ `dist/` lên hosting tĩnh. Router dùng dấu `#`, không cần rewrite. Manifest hỗ trợ shortcut “Thêm vào màn hình chính” tùy trình duyệt; đây không phải ứng dụng có service worker hay bộ nhớ đệm offline. Sau khi tải xong tài nguyên tĩnh, nghiệp vụ không cần mạng.

Lệnh kiểm TypeScript được yêu cầu, không cần binary Vite trên host:

```sh
node node_modules/typescript/bin/tsc -p tsconfig.json
```

## Màn hình

| Đường dẫn | Nội dung |
| --- | --- |
| `#/login` | Đăng nhập điền sẵn, chọn bốn vai trò demo |
| `#/` | Tổng quan, KPI, biểu đồ, lịch sắp tới, cảnh báo |
| `#/chat` | 25 hội thoại, lọc/tìm kiếm, tin mẫu, ảnh giả, ghi chú, gán người, nhãn, đóng/mở, tạo lịch, giả lập tin đến |
| `#/customers` | CRM 60 khách, tìm/lọc, phân trang, thêm khách, CSV, gộp trùng |
| `#/customers/c0` | Hồ sơ khách, lịch sử, định danh Zalo theo tài khoản, hồ sơ da có đồng ý và nhật ký, lựa chọn nhận marketing |
| `#/appointments` | Lịch ngày theo chuyên viên/phòng, lịch tuần, chờ duyệt, sửa lịch, lịch sử trạng thái |
| `#/book/lavender-q1` | Đặt lịch công khai: cơ sở → dịch vụ → chuyên viên → giờ → thông tin → chờ duyệt |
| `#/shifts` | Ca 7 ngày, click gán ca, nghỉ phép, khả dụng |
| `#/campaigns` | Bốn loại campaign, số liệu, chuỗi drip, trình tạo 6 bước, hàng rào an toàn |
| `#/inventory` | Sản phẩm, dịch vụ/gói, danh mục, định mức, tồn/lô/hạn dùng, phiếu nhập/xuất/chuyển/kiểm kê, bán hàng, nhà cung cấp |
| `#/staff` | Nhân viên, lời mời, khóa/mở, vai trò theo cơ sở, ma trận quyền và phạm vi |
| `#/reports` | Bộ lọc tháng, doanh thu theo dịch vụ/cơ sở/chuyên viên, campaign, bán sản phẩm và tồn kho |
| `#/audit` | Nhật ký nối tiếp, tìm theo hành động/người, lọc cơ sở/ngày |
| `#/settings` | Thương hiệu, cơ sở/phòng, Zalo/QR giả, thông báo/riêng tư, tin mẫu, trường dữ liệu, đặt lại |
| `#/admin` | Tenant, gói/hạn mức, tạm ngưng/kích hoạt, sức khỏe Zalo, tăng trưởng; không có truy cập khách/tin nhắn |

Nút **?** nổi mở hướng dẫn demo. Trên điện thoại, các mục quản lý khác nằm trong **Thêm**.

## Kịch bản demo 5 phút

1. **0:00–0:45:** đăng nhập Chủ sở hữu, xem tổng quan; mở Chat, bấm **Giả lập tin khách mới**. Sau khoảng 1,4 giây, hội thoại lên đầu và hiện thông báo. Chế độ riêng tư mặc định che nội dung.
2. **0:45–1:30:** chọn hội thoại, dùng tin mẫu hoặc nhập câu trả lời. Xem **Đang chờ hàng đợi → Đã gửi → Đã xem**. Thêm ghi chú nội bộ. Bấm biểu tượng lịch, chọn giờ khả dụng và lưu.
3. **1:30–2:15:** mở **Link khách đặt lịch**, chọn dịch vụ, giờ còn trống, tên và SĐT giả (ví dụ `0931234567`). Đồng ý liên hệ và xác nhận. Có đếm ngược giữ chỗ 15 phút.
4. **2:15–2:50:** trở lại Lịch hẹn → **Chờ duyệt**. Xác nhận lịch, mở Chi tiết và lần lượt **Đã check-in → Đang làm → Hoàn thành**. Lịch hoàn thành có lịch sử trạng thái.
5. **2:50–3:35:** Campaign → Tạo campaign → Theo sự kiện. Xem số khách phù hợp sau loại trừ, chèn `{ten_khach}`, xem trước nội dung và sáu hàng rào an toàn. Lên lịch trong khung 08:00–20:00.
6. **3:35–4:20:** Sản phẩm & kho → **Bán sản phẩm**, chọn khách và số lượng còn tồn. Ghi nhận thanh toán; kiểm tra phiếu xuất, số tồn giảm và giao dịch xuất hiện trong hồ sơ khách. Có thể nhập hàng, chuyển kho hoặc kiểm kê để minh họa sổ cái.
7. **4:20–5:00:** mở hồ sơ Ngọc Anh (`c0`) → Hồ sơ da & sức khỏe, rồi xem Nhật ký hoạt động. Chuyển vai trò Sale hoặc KTV để thấy menu, phạm vi và SĐT bị che. Chủ sở hữu có thể quét QR giả tại Cài đặt → Kết nối Zalo.

Nếu cần minh họa lỗi gửi, chọn hội thoại Cầu Giấy khi phiên chưa kết nối. Tin chuyển sang lỗi và có **Thử lại**. Chủ sở hữu quét QR giả rồi quay lại thử lại tin.

## Dữ liệu và quy tắc mô phỏng

- Một thương hiệu, ba cơ sở, 12 nhân viên, 60 khách, 25 hội thoại, dịch vụ, sản phẩm, campaign và lịch mẫu bám ngày hiện tại.
- Context + `useReducer` lưu trạng thái vào `localStorage` với khóa `spamkt-demo-v1`, bọc lỗi đọc/ghi. Thay đổi được giữ sau tải lại; đồng bộ tab cùng trình duyệt qua sự kiện storage. Không hỗ trợ đồng bộ giữa thiết bị.
- Chủ sở hữu xem toàn chuỗi; Quản lý chỉ Quận 1; Sale xem khách được giao; KTV chỉ lịch của mình và hội thoại được giao. Chọn cơ sở không mở rộng quyền. Chỉ Chủ sở hữu xuất CSV và kết nối Zalo.
- Hồ sơ da cần quyền và đồng ý hợp lệ; mỗi lần mở tạo nhật ký. Sale/KTV bị che SĐT và không được xem dữ liệu da.
- Queue mô phỏng xử lý tuần tự một tin mỗi tài khoản mỗi nhịp. Con số hạn mức trên giao diện để minh họa cấu hình; thời gian xử lý được tăng tốc phục vụ demo, không phải bộ rate limiter vận hành thật.
- Campaign minh họa cấu hình, loại trừ đối tượng và lịch gửi; không chạy bộ lập lịch tự gửi tin thật. Hàng rào bắt buộc không thể tắt trong demo.
- Slot đặt lịch kiểm tra ca, nghỉ, trùng lịch, thời lượng dịch vụ và thời gian dọn phòng. Giữ chỗ 15 phút là đồng hồ mô phỏng trong phiên đặt lịch, không phải khóa phân tán giữa thiết bị.
- Số tồn được cộng từ mọi dòng movement. Kiểm kê tạo dòng chênh lệch, chuyển kho tạo hai dòng, bán hàng tạo dòng xuất. Không có trường sửa tay số tồn, không sửa/xóa phiếu đã ghi.
- Vai trò tùy chỉnh và lời mời là dữ liệu minh họa; topbar dùng bốn vai trò mẫu để chuyển trải nghiệm. Super Admin không có đăng nhập thay khách hàng.
- Cài đặt → **Đặt lại dữ liệu demo** khôi phục dữ liệu mẫu và đưa về đăng nhập. Không dùng chế độ riêng tư của trình duyệt nếu cần giữ dữ liệu lâu dài.

## Kiểm tra

`scripts/verify.mjs` không dùng mạng: kiểm dữ liệu mẫu, phạm vi vai trò, sổ cái, khả dụng có ca nghỉ/dọn phòng, quyền đổi trạng thái và render 13 màn hình dưới bốn vai trò (95 kiểm tra). Đây là kiểm tra logic và render phía máy chủ, không phải kiểm thử tương tác trình duyệt hay kiểm chứng bố cục bằng ảnh chụp.

Trong môi trường thực hiện: TypeScript 0 lỗi và 95 kiểm tra đã qua. Không chạy Vite build hoặc kiểm tra trình duyệt vì binary Linux và Docker socket không được cấp quyền; chủ dự án cần build trong Docker rồi kiểm tra PC 1280px và điện thoại 375–430px trước buổi demo.

## Cấu trúc mã

- `src/data/seed.ts`: kiểu dữ liệu, dữ liệu mẫu, định dạng ngày/tiền.
- `src/store/`: context/reducer, lưu cục bộ, queue và quy tắc phạm vi/khả dụng.
- `src/components/ui/`: các thành phần giao diện và modal có focus trap.
- `src/pages/`: các module nghiệp vụ.
- `src/main.tsx`: router, đăng nhập, khung PC/mobile, hướng dẫn và toast.
- `src/index.css`: token OKLCH cùng tông ứng dụng gốc, responsive và dark mode.
- `public/`: manifest và biểu tượng SVG tự chứa.
