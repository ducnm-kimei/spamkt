# Vòng đời khóa mã hóa

Trạng thái: nháp (S0-06e2, chờ chủ dự án duyệt) · Cập nhật: 2026-10-21

Tài liệu vận hành cho master key của mã hóa phong bì (`architecture.md` §8 quyết định 8, bất biến 7 trong `CLAUDE.md`). Theo quyết định của chủ dự án ở #43: không dùng KMS, không cache khóa giữa các transaction (3); đổi master key là **một job triển khai riêng**, ứng dụng không tự bọc lại khóa khi chạy (5(a)).

## 1. Các lớp khóa

| Khóa | Ở đâu | Bọc bằng | Ghi chú |
| --- | --- | --- | --- |
| Master key | File secret ngoài DB (`CRYPTO_MASTER_KEY_FILE`), mỗi khóa có số version | — | Version hiện tại bọc mọi khóa **mới**. |
| Master key cũ được giữ lại | File keyring (`CRYPTO_MASTER_KEYRING_FILE`) | — | Chỉ để **mở** khóa đã bọc bằng version đó, không bao giờ bọc khóa mới. |
| DEK (khóa dữ liệu) theo tenant | `tenant_encryption_keys.wrapped_dek_enc` | Master key, lưu kèm `master_key_version` + `master_key_kcv` | Thêm version mới khi `rotate` hoặc khi `encrypt` thấy master hiện tại mới hơn; DEK cũ giữ nguyên để đọc dữ liệu cũ. |
| Khóa gốc blind index theo tenant | `tenant_index_keys.wrapped_index_key_enc` (S0-06e1) | Master key, lưu kèm `master_key_version` + `master_key_kcv` | Một khóa mỗi tenant, không bao giờ đổi; S0-06e3 đưa vào dùng. |

KCV (key check value) là dấu vân tay không bí mật của master key. Khi mở khóa, ứng dụng so KCV lưu trong DB với khóa đang cấu hình cho version đó:

- Không có khóa cho version được tham chiếu (không phải version hiện tại, không có trong keyring) → `CRYPTO_MASTER_KEY_UNKNOWN`.
- Có khóa nhưng KCV khác (vật liệu khác dưới cùng version) → `CRYPTO_MASTER_KEY_MISMATCH`.

Cả hai lỗi đều không tạo khóa thay thế và không ghi gì vào DB.

## 2. Cấu hình

| Biến | Ý nghĩa |
| --- | --- |
| `CRYPTO_MASTER_KEY_FILE` | File chứa master key **hiện tại**: base64 chuẩn của đúng 32 byte (`openssl rand -base64 32`). Production chỉ nhận dạng file. |
| `CRYPTO_MASTER_KEY_VERSION` | Version của master key hiện tại, số nguyên 1..2147483647. Bắt buộc ở production. |
| `CRYPTO_MASTER_KEYRING_FILE` | Tùy chọn. File JSON chứa các master key **cũ** cần giữ lại. Không đặt = hành vi một khóa như trước. |

Định dạng keyring (một object JSON, tên là version, giá trị là base64 chuẩn của 32 byte):

```json
{
  "1": "<base64 của master key version 1>",
  "2": "<base64 của master key version 2>"
}
```

Quy tắc kiểm khi khởi động (sai bất kỳ điều nào thì api **không khởi động**, lỗi chỉ nêu tên biến, không nêu giá trị, đường dẫn hay lỗi hệ thống tệp):

- Chỉ nhận dạng file, ở mọi môi trường (không có biến inline). File phải là file thường, tối đa 8 KiB, tối đa 64 version.
- Mọi version phải **nhỏ hơn** `CRYPTO_MASTER_KEY_VERSION`: không lặp version hiện tại, không có version tương lai. Không có version nào trùng tên.
- Tên version viết như số nguyên dương thông thường (`"1"`, không `"01"`, `"1e0"`, `"-1"`).
- Mỗi khóa là base64 chuẩn của đúng 32 byte; production từ chối khóa dev công khai (`DEV_MASTER_KEY`).
- Keyring rỗng (`{}`) bị từ chối: không cần keyring thì bỏ trống biến.

Bảo vệ file như file master key hiện tại: quyền `0400`, chủ là user chạy api (Docker/Compose secret), không đưa vào image, không commit, không đặt trong thư mục repository. Ứng dụng giữ khóa trong bộ nhớ suốt đời tiến trình, chỉ đưa ra bản sao, không log hay tuần tự hóa khóa; chuỗi JSON đọc từ file không xóa được khỏi bộ nhớ JavaScript.

## 3. Quy trình đổi master key (job triển khai riêng)

Đổi master key không phải thao tác trong ứng dụng: không có endpoint, job nền hay quyền DB mới (`spa_app` không cần thêm quyền `UPDATE`). Người vận hành chạy theo thứ tự:

1. **Sinh khóa mới** ngoài server ứng dụng (`openssl rand -base64 32`), chọn version mới = version hiện tại + 1. Không bao giờ dùng lại một số version cho vật liệu khác.
2. **Sao lưu** (mục 4) cả khóa mới lẫn mọi khóa cũ **trước** khi triển khai.
3. **Kiểm version đang được dùng** bằng role quản trị DB chỉ đọc (bảng bật `FORCE ROW LEVEL SECURITY` nên `spa_app` và chủ bảng đều không thấy dữ liệu của mọi tenant):

   ```sql
   SELECT master_key_version, count(*) FROM tenant_encryption_keys GROUP BY 1 ORDER BY 1;
   SELECT master_key_version, count(*) FROM tenant_index_keys GROUP BY 1 ORDER BY 1;
   ```

   Mọi version xuất hiện ở đây (và trong mọi bản sao lưu còn giữ) phải có trong cấu hình mới: hoặc là version hiện tại mới, hoặc nằm trong keyring.
4. **Phân phối secret trước**: đặt file keyring mới (thêm khóa hiện tại cũ dưới version của nó) và file master key mới lên mọi máy chạy api/worker. Chưa đổi biến version.
5. **Đổi version hiện tại** trong cùng một lần triển khai cho mọi tiến trình dùng khóa: `CRYPTO_MASTER_KEY_FILE` trỏ khóa mới, `CRYPTO_MASTER_KEY_VERSION` = version mới, `CRYPTO_MASTER_KEYRING_FILE` trỏ keyring. api từ chối khởi động nếu keyring sai quy tắc ở mục 2.
6. **Kiểm sau triển khai**: đọc được dữ liệu cũ (bọc bằng version cũ) và dữ liệu mới; tra cứu SĐT (blind index) trả cùng kết quả như trước khi đổi. Theo dõi log lỗi `CRYPTO_MASTER_KEY_UNKNOWN` / `CRYPTO_MASTER_KEY_MISMATCH`: xuất hiện là thiếu hoặc sai khóa trong keyring, dừng và sửa cấu hình, không tạo khóa mới.

Sau bước 5, DEK mới của tenant được bọc bằng master mới khi tenant đó ghi dữ liệu (`encrypt`) hoặc khi `rotate`. DEK và khóa index cũ **không** được bọc lại: chúng vẫn cần master cũ trong keyring.

## 4. Sao lưu và lưu giữ

- Mọi version master key (hiện tại và cũ) có bản sao lưu ngoại tuyến, mã hóa, đặt **tách biệt** với bản sao lưu DB, ở Việt Nam (bất biến 10), ít nhất 2 nơi, có người chịu trách nhiệm và đã thử khôi phục.
- **Không bao giờ xóa** một version khỏi keyring hay khỏi bản sao lưu khi còn bất kỳ DEK hay khóa index nào (trong DB đang chạy **hoặc** trong bản sao lưu DB còn giữ) được bọc bằng version đó. Mất master key của một version là mất vĩnh viễn mọi dữ liệu mã hóa và mọi tra cứu SĐT của các tenant phụ thuộc vào nó.
- Khôi phục DB từ bản sao lưu: trước khi chạy api trên DB đã khôi phục, chạy lại truy vấn ở bước 3 và bảo đảm keyring có đủ mọi version.
- Ngừng dùng hẳn một version cũ cần một dự án **bọc lại** (rewrap) riêng, có quyết định của chủ dự án; chưa thuộc phạm vi hiện tại.

## 5. Hoàn tác

- Trước bước 5: chỉ cần gỡ file mới, không có gì đổi trong DB.
- Sau bước 5, khi đã có ghi mới: **không quay về** cấu hình cũ. Tiến trình chạy master cũ không mở được DEK đã bọc bằng master mới (`CRYPTO_MASTER_KEY_UNKNOWN`), và keyring không nhận version lớn hơn version hiện tại. Gặp sự cố thì sửa tiến tới: giữ master mới là hiện tại, sửa keyring.
- Mọi tiến trình dùng khóa phải cùng version hiện tại; không chạy lẫn hai version hiện tại khác nhau trong thời gian dài.

## 6. Ngoài phạm vi

- KMS (quyết định 3 ở #43): `KeyProvider` đã có dạng keyring nên có thể thay sau mà không sửa code gọi.
- Tự động đổi khóa, cache khóa giữa transaction, bọc lại khóa trong ứng dụng.
- Chuyển blind index sang khóa index độc lập và cách triển khai khi đã có token cũ: S0-06e3 bổ sung vào tài liệu này.
