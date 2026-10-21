# Vòng đời khóa mã hóa

Trạng thái: nháp (S0-06e2, S0-06e3, chờ chủ dự án duyệt) · Cập nhật: 2026-10-21

Tài liệu vận hành cho master key của mã hóa phong bì (`architecture.md` §8 quyết định 8, bất biến 7 trong `CLAUDE.md`). Theo quyết định của chủ dự án ở #43: không dùng KMS, không cache khóa giữa các transaction (3); đổi master key là **một job triển khai riêng**, ứng dụng không tự bọc lại khóa khi chạy (5(a)).

## 1. Các lớp khóa

| Khóa | Ở đâu | Bọc bằng | Ghi chú |
| --- | --- | --- | --- |
| Master key | File secret ngoài DB (`CRYPTO_MASTER_KEY_FILE`), mỗi khóa có số version | — | Version hiện tại bọc mọi khóa **mới**. |
| Master key cũ được giữ lại | File keyring (`CRYPTO_MASTER_KEYRING_FILE`) | — | Chỉ để **mở** khóa đã bọc bằng version đó, không bao giờ bọc khóa mới. |
| DEK (khóa dữ liệu) theo tenant | `tenant_encryption_keys.wrapped_dek_enc` | Master key, lưu kèm `master_key_version` + `master_key_kcv` | Thêm version mới khi `rotate` hoặc khi `encrypt` thấy master hiện tại mới hơn; DEK cũ giữ nguyên để đọc dữ liệu cũ. |
| Khóa gốc blind index theo tenant | `tenant_index_keys.wrapped_index_key_enc` (S0-06e1) | Master key, lưu kèm `master_key_version` + `master_key_kcv` | 32 byte ngẫu nhiên, độc lập với mọi DEK; một khóa mỗi tenant, không bao giờ đổi (mục 7). |

KCV (key check value) là dấu vân tay không bí mật của master key. Khi mở khóa, ứng dụng so KCV lưu trong DB với khóa đang cấu hình cho version đó:

- Không có khóa cho version được tham chiếu (không phải version hiện tại, không có trong keyring) → `CRYPTO_MASTER_KEY_UNKNOWN`.
- Có khóa nhưng KCV khác (vật liệu khác dưới cùng version) → `CRYPTO_MASTER_KEY_MISMATCH`.
- Version hiện tại của tiến trình **cũ hơn** master của khóa mới nhất đã lưu, khi tiến trình định tạo khóa (DEK hay khóa gốc) → `CRYPTO_MASTER_KEY_OUTDATED` (quy tắc 4a). Keyring không thiếu gì: tiến trình đang chạy cấu hình cũ, dừng nó và triển khai cấu hình mới (mục 5).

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
- Mọi version phải **nhỏ hơn** `CRYPTO_MASTER_KEY_VERSION`: không lặp version hiện tại, không có version tương lai. Không có version nào trùng tên (kể cả viết khác nhau như `"1"` và `"\u0031"`). Không có hai khóa trùng byte nhau, không khóa cũ nào trùng byte với khóa hiện tại (dấu hiệu nhầm file).
- Tên version viết như số nguyên dương thông thường (`"1"`, không `"01"`, `"1e0"`, `"-1"`).
- Mỗi khóa là base64 chuẩn của đúng 32 byte; production từ chối khóa dev công khai (`DEV_MASTER_KEY`).
- Keyring rỗng (`{}`) bị từ chối: không cần keyring thì bỏ trống biến.

Bảo vệ file như file master key hiện tại: quyền `0400`, chủ là user chạy api (Docker/Compose secret), không đưa vào image, không commit, không đặt trong thư mục repository. Ứng dụng giữ khóa trong bộ nhớ suốt đời tiến trình, chỉ đưa ra bản sao, không log hay tuần tự hóa khóa; chuỗi JSON đọc từ file không xóa được khỏi bộ nhớ JavaScript.

## 3. Quy trình đổi master key (job triển khai riêng)

Đổi master key không phải thao tác trong ứng dụng: không có endpoint, job nền hay quyền DB mới (`spa_app` không cần thêm quyền `UPDATE`). Ký hiệu: N = version hiện tại, N+1 = version mới.

**Nguyên tắc ràng buộc thứ tự:** api chỉ nhận keyring có mọi version **nhỏ hơn** `CRYPTO_MASTER_KEY_VERSION`. Keyring mới chứa version N, nên nó chỉ hợp lệ đi cùng `CRYPTO_MASTER_KEY_VERSION=N+1`. Vì vậy **không bao giờ sửa tại chỗ** file keyring hay file master key mà cấu hình đang chạy trỏ tới: nếu file keyring đang dùng bị thay bằng bản có version N trong khi version vẫn là N, **mọi lần khởi động lại** (container restart, máy reboot, OOM) đều thất bại cho tới khi đổi version, tức là sập dịch vụ. Secret mới luôn đặt ở **đường dẫn mới**, và ba biến (`CRYPTO_MASTER_KEY_FILE`, `CRYPTO_MASTER_KEY_VERSION`, `CRYPTO_MASTER_KEYRING_FILE`) đổi **cùng nhau trong một thay đổi cấu hình, một lần triển khai**.

1. **Sinh khóa mới** ngoài server ứng dụng (`openssl rand -base64 32`), version N+1. Không bao giờ dùng lại một số version cho vật liệu khác. Khởi động lại lúc này: không ảnh hưởng (chưa có gì trên server).
2. **Sao lưu** (mục 4) cả khóa mới lẫn mọi khóa cũ **trước** khi triển khai. Khởi động lại: không ảnh hưởng.
3. **Kiểm version đang được dùng** (truy vấn ở mục 3a). Mọi version xuất hiện (và trong mọi bản sao lưu DB còn giữ) phải có trong cấu hình mới: hoặc là N+1, hoặc nằm trong keyring mới. Khởi động lại: không ảnh hưởng (chỉ đọc).
4. **Đặt secret mới ở đường dẫn mới** trên mọi máy chạy api/worker, ví dụ `master-key-v<N+1>` và `keyring-v<N+1>.json` (keyring mới = keyring cũ + khóa version N). Không xóa, không ghi đè file đang dùng; cấu hình đang chạy chưa tham chiếu file mới. Khởi động lại lúc này: tiến trình vẫn đọc cấu hình cũ (master N, keyring cũ), khởi động bình thường.
5. **Đổi cấu hình trong một lần triển khai**: cùng một thay đổi (cùng file `.env`/compose, cùng commit cấu hình) đặt `CRYPTO_MASTER_KEY_FILE` → `master-key-v<N+1>`, `CRYPTO_MASTER_KEY_VERSION` → N+1, `CRYPTO_MASTER_KEYRING_FILE` → `keyring-v<N+1>.json`; rồi tạo lại container của **mọi** tiến trình dùng khóa (dừng hết tiến trình cũ rồi mới chạy tiến trình mới, không rolling). Nếu nền tảng secret buộc dùng tên cố định (Docker secret cùng tên), thì thay nội dung secret và đổi biến version phải nằm trong **cùng** lệnh triển khai tạo lại container (`docker compose up -d` với cả hai thay đổi), không có lúc nào container khởi động với chỉ một nửa thay đổi. Khởi động lại sau bước này: dùng cấu hình mới, khởi động bình thường. api từ chối khởi động nếu keyring sai quy tắc ở mục 2; khi đó hoàn tác theo mục 5 (chưa có ghi mới).
6. **Kiểm sau triển khai**: đọc được dữ liệu cũ (bọc bằng version cũ) và dữ liệu mới; tra cứu SĐT (blind index) trả cùng kết quả như trước khi đổi. Theo dõi log lỗi `CRYPTO_MASTER_KEY_UNKNOWN` / `CRYPTO_MASTER_KEY_MISMATCH`: xuất hiện là thiếu hoặc sai khóa trong keyring, dừng và sửa cấu hình, không tạo khóa mới. `CRYPTO_MASTER_KEY_OUTDATED` là còn tiến trình chạy master cũ: dừng tiến trình đó.
7. **Dọn file cũ** (`master-key-v<N>`, keyring cũ) khỏi server ứng dụng chỉ sau khi bước 6 đạt; bản sao lưu ngoại tuyến của khóa N giữ nguyên (mục 4).

Sau bước 5, DEK mới của tenant được bọc bằng master mới khi tenant đó ghi dữ liệu (`encrypt`) hoặc khi `rotate`. DEK và khóa index cũ **không** được bọc lại: chúng vẫn cần master cũ trong keyring.

### 3a. Truy vấn version đang được dùng

Bảng khóa bật `FORCE ROW LEVEL SECURITY`: `spa_app` và cả chủ bảng (`spa_migrator`) chỉ thấy hàng của tenant trong `app.tenant_id` (không đặt thì truy vấn lỗi, đặt một tenant thì chỉ thấy tenant đó). Vì vậy chạy bằng **superuser** hoặc một role kiểm toán riêng có `BYPASSRLS`, chỉ có `SELECT` trên các bảng này, dùng xong thì khóa lại. **Không có hàng nào KHÔNG phải là bằng chứng một version không còn dùng**: rất có thể là role không vượt RLS.

```sql
-- 0. Phải trả về true; false thì dừng, mọi kết quả bên dưới vô nghĩa.
SELECT rolsuper OR rolbypassrls AS sees_all_tenants FROM pg_roles WHERE rolname = current_user;
-- 1. Đối chiếu: số tenant, số tenant có DEK, tổng số DEK.
SELECT (SELECT count(*) FROM tenants) AS tenants,
       (SELECT count(DISTINCT tenant_id) FROM tenant_encryption_keys) AS tenants_with_dek,
       (SELECT count(*) FROM tenant_encryption_keys) AS deks;
-- 2. Version đang dùng; tổng cột count phải bằng deks ở truy vấn 1.
SELECT master_key_version, count(*) FROM tenant_encryption_keys GROUP BY 1 ORDER BY 1;
-- 3. Khóa index (bảng tenant_index_keys có từ S0-06e1, #79). Trả NULL = bảng chưa có, bỏ qua bước 4.
SELECT to_regclass('public.tenant_index_keys');
-- 4. Chỉ chạy khi truy vấn 3 khác NULL.
SELECT master_key_version, count(*) FROM tenant_index_keys GROUP BY 1 ORDER BY 1;
```

Trước khi bỏ bất kỳ version nào khỏi keyring (chỉ trong dự án bọc lại, mục 4): truy vấn 0 trả `true`; `tenants` > 0 mà `deks` = 0 hoặc `tenants_with_dek` = 0 thì **dừng** và kiểm lại role (một hệ thống đang chạy có tenant có dữ liệu mã hóa thì phải có DEK); tổng các nhóm ở truy vấn 2 bằng `deks`, ở truy vấn 4 bằng `SELECT count(*) FROM tenant_index_keys`; và kết quả được người thứ hai đối chiếu.

## 4. Sao lưu và lưu giữ

- Mọi version master key (hiện tại và cũ) có bản sao lưu ngoại tuyến, mã hóa, đặt **tách biệt** với bản sao lưu DB, ở Việt Nam (bất biến 10), ít nhất 2 nơi, có người chịu trách nhiệm và đã thử khôi phục.
- **Không bao giờ xóa** một version khỏi keyring hay khỏi bản sao lưu khi còn bất kỳ DEK hay khóa index nào (trong DB đang chạy **hoặc** trong bản sao lưu DB còn giữ) được bọc bằng version đó. Mất master key của một version là mất vĩnh viễn mọi dữ liệu mã hóa và mọi tra cứu SĐT của các tenant phụ thuộc vào nó.
- Khôi phục DB từ bản sao lưu: trước khi chạy api trên DB đã khôi phục, chạy lại truy vấn ở mục 3a và bảo đảm keyring có đủ mọi version.
- Ngừng dùng hẳn một version cũ cần một dự án **bọc lại** (rewrap) riêng, có quyết định của chủ dự án; chưa thuộc phạm vi hiện tại.

## 5. Hoàn tác

- Trước bước 5: không có gì đổi trong cấu hình đang chạy hay DB; chỉ cần xóa file ở đường dẫn mới. Khởi động lại vẫn an toàn.
- Bước 5 thất bại (api không khởi động với cấu hình mới) và chưa có ghi mới: trả **cả ba biến** về giá trị cũ trong một lần triển khai (file cũ vẫn còn nguyên vì bước 4 không ghi đè). Không bao giờ trả riêng biến version: cấu hình version N với keyring mới (chứa N) bị từ chối khi khởi động.
- Sau bước 5, khi đã có ghi mới: **không quay về** cấu hình cũ. Tiến trình chạy master cũ không mở được DEK đã bọc bằng master mới (`CRYPTO_MASTER_KEY_UNKNOWN`), và keyring không nhận version lớn hơn version hiện tại. Gặp sự cố thì sửa tiến tới: giữ master mới là hiện tại, sửa keyring (lại ở đường dẫn mới, đổi biến trong một lần triển khai).
- Mọi tiến trình dùng khóa phải cùng version hiện tại. Nếu lỡ có tiến trình cũ chạy song song, nó báo `CRYPTO_MASTER_KEY_UNKNOWN` khi gặp DEK bọc bằng master mới, `CRYPTO_MASTER_KEY_OUTDATED` khi định tạo khóa; dừng nó.

## 6. Ngoài phạm vi

- KMS (quyết định 3 ở #43): `KeyProvider` đã có dạng keyring nên có thể thay sau mà không sửa code gọi.
- Tự động đổi khóa, cache khóa giữa transaction, bọc lại khóa trong ứng dụng.

## 7. Khóa blind index (S0-06e3)

- Chỉ `encrypt` và `initialize` tạo khóa gốc (bọc bằng master hiện tại, purpose `index` riêng, binding `tenant_index_keys.wrapped_index_key_enc:<tenant>`); `rotate`, `decrypt`, `blindIndex` không bao giờ tạo. Khóa được bọc **trước** khi lấy lock của tenant; có tiến trình khác tạo trước thì bỏ bản của mình. Không bao giờ bọc bằng master cũ hơn master của DEK mới nhất (4a): `CRYPTO_MASTER_KEY_OUTDATED`, không lưu gì (kiểm trước khi bọc và lại dưới lock).
- `blindIndex` chỉ đọc (chạy được trong `READ ONLY`): tenant chưa có khóa gốc → `null` ("không khớp"); thiếu master trong keyring → `CRYPTO_MASTER_KEY_UNKNOWN`, không bao giờ `null`; khóa gốc hỏng → `CRYPTO_INDEX_KEY_UNWRAP_FAILED`.
- Khóa HMAC = HKDF-SHA256(khóa gốc, salt = UUID tenant, info = `spamkt-blind-index-v2` NUL mục đích). Xoay DEK và đổi master key (mục 3, giữ master cũ trong keyring) không đổi token.
- `initialize` (S0-09 gọi khi tạo tenant) không bao giờ thêm DEK khi tenant đã có DEK, kể cả khi tiến trình khác (master cũ hơn hay mới hơn) vừa tạo v1 trong lúc nó chờ lock.

**Triển khai:** tenant có DEK v1 từ trước S0-06e3 chưa có khóa gốc, nên `blindIndex` trả `null` ("không khớp") cho tenant đó tới lần `encrypt`/`initialize` kế tiếp. Trước khi bất kỳ tính năng nào dựa vào tra cứu/gộp trùng SĐT, chạy `initialize` một lần cho **mọi** tenant đang có (tạo khóa gốc còn thiếu, không thêm DEK).

**Token cũ (thuật toán S0-06d, dẫn xuất từ DEK v1):** tới S0-06e3 chưa có bảng hay cột nào lưu blind index, nên đổi thuật toán bây giờ an toàn, không cần chuyển đổi. Tenant đã có DEK từ trước mà chưa có khóa gốc nhận `null` cho tới lần `encrypt`/`initialize` kế tiếp. Nếu sau này cần đổi thuật toán khi đã lưu token: dừng mọi tiến trình ghi tra cứu, tạo khóa cho các tenant, tính lại token từ SĐT gốc đã chuẩn hóa, kiểm gộp trùng, rồi triển khai mọi tiến trình đọc/ghi cùng lúc; không trộn hai thuật toán, không dẫn xuất khóa mới từ DEK.

**Hoàn tác:** revert code khi chưa lưu token nào là đủ (dòng `tenant_index_keys` thừa vô hại). Khi đã lưu token thì không quay về: giữ bảng, khóa và master key, sửa tiến tới.
