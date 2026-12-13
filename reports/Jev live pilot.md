# Kết quả pilot Jev và worker thật

Ngày 12/12/2026 · nhánh `feat/wfcoc-jev` · base `3006c985` cùng thay đổi working tree.

**Kết quả: PASS trong phạm vi đã triển khai — API Jev thật, cache assessment, context builder, dispatcher và worker model thật.** Đây chưa phải nghiệm thu controller Jev tự điều phối sprint/callback hoặc giữ native session task; hai phần đó chưa được triển khai.

Số liệu máy đọc: [results.json](../research_notes/jev-live-pilot/results.json). Harness chạy thủ công: `research_notes/jev-live-pilot/run.py`. Log/artifact riêng của lượt chạy: `/tmp/opencode/jev-live-0u5peczj/`.

## 1. Task và đường chạy

Dùng repo fixture cô lập với một helper Python `normalize_task_ids(values)`: trim, bỏ rỗng, chống trùng giữ thứ tự, kiểm định ID, nhận generator và không sửa input. Không dùng dữ liệu/dịch vụ sản phẩm.

```text
Brief task
  → Jev thật đánh giá/chọn model
  → Brainstorm thật bằng Flash
  → Planning thật bằng Flash, xuất plan + prompt phase
  → Điều phối viên đọc/kiểm artifact
  → Context builder dựng prompt 2.841 byte
  → Worker Flash viết code thật, dùng assessment code đã cache
  → make test: 8/8 pass
  → Reviewer Sonnet độc lập: REVIEW_VERDICT: PASS
  → Ghi event kết quả vào state store
```

Tám test đã được chạy đỏ trên stub trước khi worker viết code, sau đó xanh. Worker chỉ đổi `task_ids.py`; reviewer kiểm diff/code/test thật ở worktree riêng. Hai commit phục vụ baseline/review chỉ tồn tại trong repo fixture tạm; không commit/push/merge dự án.

Điều phối giữa các bước và kiểm nội dung planning trong lượt này do harness/phiên tương tác thực hiện, không phải controller callback tương lai. Token của phiên tương tác không nằm trong receipt bên dưới, nên không gọi các số này là tổng token của một sprint tự động.

## 2. API Jev và cache

Model thực trả lời: **`jev-1.14.0`**, gọi bằng alias `jev-latest`.

| Kiểm tra | Thời gian CLI | Request Jev tích lũy | Kết quả |
|---|---:|---:|---|
| Code assessment đầu tiên | 0,553 giây | 1 | Chọn `go_flash` |
| Cùng brief/scope lần hai | 0,052 giây | 1 | Cache hit, không thêm request |
| Đổi scope/tiêu chí generator | 0,383 giây | 2 | Đánh giá lại, vẫn chọn Flash |
| Agent brainstorm | Trong thời gian worker | 3 | Jev chọn Flash |
| Agent planning | Trong thời gian worker | 4 | Jev chọn Flash |
| Code/review thực thi | Trong thời gian worker | **4** | Code tái sử dụng assessment; review theo policy |

Tổng **4 request**, **3.010 input token**, **236 output token**. Output Jev miễn phí theo giá niêm yết hiện hành. Với $0,042/triệu input token, phần Jev tham chiếu khoảng **$0,00012642**; đây là phép tính từ bảng giá, không phải hóa đơn.

Nguồn giá đối chiếu trong lượt này: [TypeSafe models](https://docs.typesafe.ai/models.md).

Các lựa chọn Flash có xác suất cao nhất trong pool Flash/GLM/Sonnet/abstain, confidence khoảng 0,40–0,48. Một case thành công không đủ chứng minh confidence đã hiệu chuẩn cho mọi task.

## 3. Worker thật và usage

| Vai | Route thực thi | Thời gian helper | Usage ghi nhận |
|---|---|---:|---:|
| Brainstorm | OpenCode Go / DeepSeek Flash | 20,432 giây | 38.928 total do wrapper báo |
| Planning | OpenCode Go / DeepSeek Flash | 29,392 giây | 53.036 total do wrapper báo |
| Code | OpenCode Go / DeepSeek Flash | 13,603 giây | 39.685 total do wrapper báo |
| Review | Claude / Sonnet 5.5 | 12,606 giây | 128.925 gồm input/cache/output |

Tổng Flash được wrapper báo: **131.649 token**. Hiện wrapper chưa truyền đủ component input/output/cache riêng tới dispatcher; không tự đoán những phần thiếu.

Sonnet review: input 10, cache-write 14.678, cache-read 113.249, output 988. CLI báo `total_cost_usd=0.0799369` với `costBasis=list`; tài khoản dùng gói Max nên đây không phải số tiền mặt tăng thêm được xác nhận. Không cộng nó với phí Jev/Go để tạo một “tổng hóa đơn” không có căn cứ.

Token trên là usage cộng qua các lượt gọi/tool, không phải số token sinh mới hay độ dài prompt. Payload phase 2.841 byte không đồng nghĩa toàn bộ context hệ thống/model chỉ có kích thước đó.

## 4. Hai lỗi tích hợp phát hiện và sửa

### Giới hạn không áp vào fallback

Pilot đặt timeout 90 giây và Claude budget $0,50/lượt, nhưng descriptor fallback còn giữ timeout/budget mặc định lớn hơn. Nguyên nhân: override chỉ gán cho primary, còn fallback được tạo riêng.

- Thêm assertion cho cả baseline và active assessment; thấy đỏ vì fallback timeout 2.700 thay vì 123 trong fixture test.
- Sửa router áp override của invocation cho mọi fallback cuối cùng, kể cả fallback của profile Jev.
- Test và toàn bộ hồi quy xanh.

### OpenCode cài dưới HOME bị sandbox che mất

Worker brainstorm đầu tiên không khởi động được: `bwrap: execvp opencode: No such file or directory`. CLI trên máy là symlink từ `.local/bin` tới executable trong `.local/lib`, trong khi sandbox che HOME.

- Thêm fixture executable ở HOME, kèm file riêng tư bên cạnh: thấy đỏ trước sửa.
- Resolve executable thật, mount **riêng file executable read-only** và gọi bằng đường dẫn tuyệt đối. Không tắt sandbox hoặc mở cả HOME/.local/lib.
- Test mới xác nhận chạy được executable nhưng không đọc được private sibling; các test git object/ref/config/hook vẫn bị chặn như cũ.
- Retry có mục tiêu sau lỗi trước inference; Jev dùng cache brainstorm. Có **5 invocation helper** gồm 1 lỗi hạ tầng trước model và **4 lượt worker inference thành công**. Lỗi đầu không bị xóa khỏi receipt/log.

## 5. Kiểm tra ràng buộc

Tất cả pass, không thêm request Jev:

- Code fix round 2 giữ Opus và `never_downgrade`.
- Review R3 giữ Opus và `never_downgrade`.
- Không bật được profile xingchi reserve khi chưa đủ điều kiện/triển khai.
- Hash prompt lệch bị context builder từ chối.
- Event phase đã test/review được ghi bền vào ledger.

Hồi quy sau hai bản sửa: `PYTHONWARNINGS=ignore::ResourceWarning TMPDIR=/tmp/opencode make hooks-test` — **206 Python test pass và toàn bộ shell suite pass**, gồm ca executable trong HOME mới. `git diff --check` pass.

## 6. Kết luận và phần chưa được chứng minh

Đã có bằng chứng phần model-routing/context/helper hoạt động với **API và model thật**. Task đơn giản này đã đưa brainstorm/planning sang Flash thay vì Sonnet của baseline, code đạt test và review; baseline code low vốn đã là Flash nên không tính đó là tiết kiệm mới.

Chưa có đối chứng M0/M1 hoặc E0/E1 trên cùng workload, nên **chưa kết luận phần trăm tiết kiệm**. Chưa kiểm controller tự chọn task/phase tiếp theo, native task resume, context repair hoặc một sprint tự động. Những mục đó cần P3/P4 và canary riêng; kết quả pilot này không thay thế chúng.
