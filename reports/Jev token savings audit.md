# Đo token điều phối trước khi đưa Jev vào spamkt

**Kết luận:** lịch sử S15 có 10 lượt xử lý mở task tiếp theo dùng **6.228.209 token Sonnet**, gồm cache. Chuyển các lượt tương đương sang runner + Jev có thể tránh ngân sách Sonnet này nếu đủ metadata, giữ đúng điều kiện dispatch và không phải fallback. Đây là **17,66% token leader, nhưng chỉ 0,73% tổng token Claude quan sát được của S15**, chưa phải mức tiết kiệm đã kiểm chứng bằng Jev. Phần lớn quyết định mẫu còn có thể giải bằng luật thuần.

**Đích tiết kiệm lớn hơn là Sonnet điều phối bên trong từng task:** 17 task đã đánh dấu `done` có **200.855.077 token** ở các phiên đó. Tuy nhiên các phiên này còn đọc code, gọi planner/reviewer và xử lý lỗi; không thể thay toàn bộ bằng một bộ chọn đáp án.

## 1. Dữ liệu và cách đếm

- Snapshot transcript: **2026-12-12 04:24:07 UTC / 11:24:07 Việt Nam**.
- Đọc **1.082 file JSONL, khoảng 759 MB** thuộc các worktree `spamkt-cook2-s*` trên tài khoản mặc định và `acc1`, `acc2`, `acc3`. Không đọc credential, không gọi model, không tác động session đang chạy.
- Khử trùng toàn bộ theo `message.id`: **32.171 block assistant → 17.603 phản hồi model duy nhất**. Nhiều block là thinking/tool/text của cùng một phản hồi, hoặc lịch sử được chép sang phiên resume. Có 2 block khác usage; giữ phiên bản có output đầy đủ hơn. Không có dòng JSON hỏng trong mẫu transcript.
- Ghép session điều phối task qua `usage.md`, runner log và lời gọi workflow đầu phiên; tách leader sprint, task orchestrator và agent con.
- Bổ sung **236 kết quả implementer JSON** tìm được trong trạng thái lưu của task và worktree còn tồn tại, vì implementer chạy `--no-session-persistence` (`scripts/workflow-stable/phase.sh:126–127`). Khử trùng theo session ID; không có session trùng với transcript chính. Có **20 file không có kết quả usage hợp lệ**, không tính chúng thành 0 token.
- Số chính trong báo cáo tập trung vào **S15**, vì đây là workflow gần hiện tại nhất; đã đọc bằng mắt các episode leader S15. S10/S11 chỉ dùng làm đối chiếu khối lượng, không áp cùng tỷ lệ tiết kiệm.

**Định nghĩa token thô:**

```text
total = input_tokens
      + cache_creation_input_tokens
      + cache_read_input_tokens
      + output_tokens
```

Đây là tổng usage cộng qua nhiều lần gọi, **không phải số token được sinh mới, độ dài context hay mức trừ quota thuê bao**. Một context 100k được đọc cache sáu lần tạo 600k cache-read trong phép đếm này. Không nhân toàn bộ số đó với giá input thông thường.

**Phạm vi chưa đầy đủ:** không có tổng usage OpenCode trong mẫu số, không bảo đảm mọi implementer thất bại hay file đã bị xóa đều còn lưu. Các tỷ lệ “toàn bộ” bên dưới chỉ có nghĩa **toàn bộ Claude ghi nhận được trong mẫu**, không phải hóa đơn toàn dự án. Trạng thái `done` lấy từ bảng S15 ở checkout tại lúc đo, không phải khẳng định mọi cổng đều xanh; một số task lịch sử đã được chủ dự án đóng thủ công.

Nguồn tái kiểm: [summary.json](../research_notes/jev-token-audit/summary.json), [inventory.json](../research_notes/jev-token-audit/inventory.json), [savings.json](../research_notes/jev-token-audit/savings.json).

## 2. Leader sprint đã dùng bao nhiêu?

| Leader | Phản hồi model duy nhất | Token thô, gồm cache |
|---|---:|---:|
| S10 | 380 | 38.685.457 |
| S11 | 51 | 5.254.094 |
| S15 | 334 | 35.261.041 |

S11 trong mẫu có nhiều trao đổi với chủ dự án, xử lý lỗi workflow và khởi động S15; không phải đối chứng một sprint đã chạy đủ. Leader đời cũ như S5 còn tự làm phase code nên không dùng tổng của chúng làm ngân sách “chỉ dispatch”.

**Chi tiết leader S15:**

| Thành phần | Token |
|---|---:|
| Input chưa cache | 749 |
| Cache write, TTL 1 giờ | 1.737.862 |
| Cache read | 33.420.650 |
| Output | 101.780 |
| **Tổng** | **35.261.041** |

Leader S15 có **80 episode**, tức lượt yêu cầu/đánh thức cần xử lý, tạo 334 phản hồi model. Không đồng nhất episode với một API call.

## 3. Mẫu dispatch có thể đưa ra khỏi Sonnet

Tìm được **10 episode** tự động có `SLOT`, trong đó 3 episode chỉ có SLOT và 7 episode kèm `RED S15-04` cũ. Phản hồi lịch sử cho thấy leader xử lý mở task, kiểm điều kiện, xác nhận sự kiện; một số lượt còn mất công chuyển cấu hình worker sau spawn. Có một lượt từ chối mở task vì leader đọc dependency cũ. Đây là ngân sách của các lượt **xử lý dispatch**, không phải 10 quyết định đều đúng hoặc 10 lần spawn thành công độc lập.

| Lượt xử lý | Phản hồi model | Token thô |
|---|---:|---:|
| S15-02, hai lượt liên tiếp | 8 | 822.943 |
| Mở S15-03 và S15-04 | 5 | 491.582 |
| Mở S15-05 và S15-06 | 5 | 579.331 |
| Mở S15-09 và S15-11 | 10 | 1.203.871 |
| Mở S15-08 | 3 | 317.564 |
| Mở S15-14 | 7 | 690.195 |
| Mở S15-07 | 5 | 562.424 |
| Mở S15-15 | 7 | 886.833 |
| Mở S15-12 | 7 | 673.466 |
| **Tổng 10 episode** | **57** | **6.228.209** |

Trong tổng này: **113 input chưa cache + 322.444 cache write + 5.888.861 cache read + 16.791 output**. Trung bình **622.821 token/episode**, thấp nhất 317.564, cao nhất 1.203.871.

### Kịch bản Jev — giả định, chưa gọi thực tế

Giả sử executor đã làm thay mọi thao tác cơ học, Jev nhận đúng một snapshot nhỏ mỗi episode và không phải gọi lại Sonnet:

| Giả định input Jev mỗi episode | Input Jev cho 10 episode | Tiền API Jev |
|---|---:|---:|
| 2.000 token | 20.000 | $0,00084 |
| 5.000 token | 50.000 | $0,00210 |
| 10.000 token | 100.000 | $0,00420 |

So với ngân sách dispatch đã quan sát, có thể tránh **6,23 triệu token Sonnet**, rồi phát sinh lượng token Jev theo kịch bản. Phép trừ danh nghĩa cho ra giảm 98,4–99,7% lượng token ở riêng nhóm này, nhưng **hai model dùng tokenizer khác nhau**, input Jev chưa được đo, và chưa tính fallback/rework. Không gọi đây là benchmark giảm token hay chất lượng đã đạt.

- **MVP chỉ xử lý batch SLOT thuần:** 3 episode, ngân sách Sonnet **1.314.525 token**, tương đương **3,73% token leader / 0,15% token Claude S15 quan sát được**.
- **Mở rộng xử lý SLOT kèm RED đã xác minh là cũ:** cả 10 episode, ngân sách **6.228.209 token**, tương đương **17,66% token leader / 0,73% token Claude S15 quan sát được**. Cần selective ack, kiểm trạng thái và cấu hình worker trong code trước khi tự động hóa nhóm này.
- **Kiểm tra gần cơ chế một phiên resume hơn:** 7 episode từ 10:55 UTC ngày 11/12, vẫn dùng **4.913.684 token**, trung bình 701.955/episode. Vì vậy không phải toàn bộ lợi ích chỉ đến từ các phiên cold-start trước đó; vẫn có lỗi cấu hình worker và sự kiện cũ trong nhóm này.

### Giá trị riêng của Jev chưa được chứng minh

**7/10 episode chỉ có một ứng viên; 3/10 có hai ứng viên. Không episode nào có nhiều ứng viên hơn slot trống.** Không có bài toán tranh slot cần xếp hạng trong mẫu này. Vẫn cần kiểm xung đột vùng code và blocker, nhưng nếu có manifest tốt, phần lớn có thể thực thi bằng luật mà không cần Jev.

Do đó mức tránh 6,23 triệu token là tiềm năng của **đưa orchestration ra khỏi LLM**, không phải lợi ích riêng đã chứng minh của model Jev so với runner thuần.

Chi tiết từng episode, timestamp, nguồn transcript và kết quả: trường `examples` của [savings.json](../research_notes/jev-token-audit/savings.json). Bản phân loại để kiểm lại: [classifications.json](../research_notes/jev-token-audit/classifications.json).

## 4. Những token đã có thể giảm bằng runner hiện tại

| Nhóm lịch sử S15 | Episode | Token thô |
|---|---:|---:|
| Mở/resume leader rồi chỉ thấy không có sự kiện | 11 | 3.814.767 |
| RED/RERUN/LANE, chạy lại hoặc chỉ cảnh báo | 8 | 3.180.618 |
| SLOT dispatch, gồm sự kiện RED cũ | 10 | 6.228.209 |
| FIX/ngoại lệ tự động, giữ LLM trong MVP | 10 | 6.258.013 |
| Chat chủ dự án và yêu cầu khác, giữ LLM | 41 | 15.779.434 |

**Không cộng hai nhóm đầu thành “Jev tiết kiệm thêm”.** Runner hiện đã tự respawn RED, tự xử lý RERUN và có thay đổi về resume/session. Log S15 ghi các lần không đánh thức leader ở `runner.log:267,810,953,1005,1406`. Đối chứng tương lai phải là phiên bản runner hiện hành, không phải tái tạo các lần mở leader thừa của quá khứ.

## 5. Điều phối bên trong task mới là phần lớn hơn

Đã ghép được phiên Sonnet orchestrator cho **17/17 task S15 đang `done` trong bảng local**:

| Task | Phiên orchestrator nhận diện được | Phản hồi model | Token thô của orchestrator |
|---|---:|---:|---:|
| S15-01 | 1 | 33 | 3.857.252 |
| S15-02 | 2 | 49 | 4.893.261 |
| S15-03 | 8 | 192 | 20.110.025 |
| S15-04 | 9 | 222 | 23.127.660 |
| S15-05 | 11 | 189 | 19.965.634 |
| S15-06 | 7 | 146 | 15.875.057 |
| S15-07 | 11 | 248 | 26.133.538 |
| S15-08 | 6 | 171 | 21.963.506 |
| S15-09 | 7 | 165 | 17.957.000 |
| S15-11 | 4 | 82 | 8.325.843 |
| S15-13 | 2 | 67 | 9.307.791 |
| S15-14 | 4 | 107 | 12.213.068 |
| S15-16 | 1 | 27 | 2.853.686 |
| S15-17 | 1 | 22 | 2.000.534 |
| S15-18 | 2 | 47 | 4.901.917 |
| S15-19 | 2 | 41 | 4.122.112 |
| S15-20 | 2 | 32 | 3.247.193 |
| **Tổng** | | **1.840** | **200.855.077** |

Trong đó **193,03 triệu cache-read; 7,11 triệu cache-write; 711.903 output; 3.693 input chưa cache**. Những phiên này không chỉ gọi leader: chúng đọc task, kiểm code, gọi planner/reviewer, viết handoff, chọn cách xử lý review và chạy phase/gate/merge. Ví dụ S15-06 có 7 phiên và 146 phản hồi Sonnet ngoài các lượt implementer và reviewer đã tách riêng.

**Không suy ra có thể xóa 200,86 triệu token bằng Jev.** Cần đưa các bước có quy tắc vào state machine: nhận kế hoạch → chạy phase → nhận kết quả → gọi reviewer độc lập → đưa lỗi cho worker → chạy cổng → chuyển phase. Giữ những quyết định cần tạo nội dung cho LLM; Jev chỉ chọn trong các hành động đã định nghĩa.

Để thấy quy mô đầu tư, phép phân tích nhạy cảm dưới đây dùng tổng **710.721.476 token Claude quan sát được gắn với 17 task đã done**, không gồm leader chung:

| Giả định phần token orchestrator task tránh được | Sonnet tránh được | Tỷ lệ so với Claude ghi nhận của 17 task |
|---|---:|---:|
| 10% | 20,09 triệu | 2,83% |
| 25% | 50,21 triệu | 7,07% |
| 50% | 100,43 triệu | 14,13% |

**Đây là giả định nhạy cảm, không phải dự báo khả năng của Jev.** Chưa phân loại và xác nhận từng bước của 1.840 phản hồi task, chưa đo lượng token Jev thay thế hoặc chi phí rework, nên chưa chọn mức nào làm kỳ vọng thực tế.

## 6. Tiền tiết kiệm: phải tính cache và thuê bao

Áp **giá API tiêu chuẩn hiện công bố của Sonnet 5.5**, đúng model ghi trong transcript:

```text
USD = (input × 2
     + cache-write-1h × 4
     + cache-write-5m × 2,5
     + cache-read × 0,1
     + output × 10) / 1.000.000
```

- Leader S15: **$11,31 API-equivalent**.
- Nhóm 10 episode dispatch: **$2,0468 API-equivalent**.
- Jev giả định 5k input/episode: **$0,0021** cho cùng 10 episode.
- Chênh lệch trực tiếp có điều kiện: khoảng **$2,0447** cho nhóm này, trước fallback, cache của những lượt leader còn lại, retry, hosting và rework.

Nguồn giá đối chiếu ngày 12/12/2026: [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [TypeSafe models](https://docs.typesafe.ai/models.md).

Đây **không phải hóa đơn lịch sử hay số tiền chắc chắn giảm ở gói thuê bao**. Thuê bao cố định có thể được lợi về headroom và hạn mức nhưng không tự giảm phí tháng. Không có công thức quota nội bộ để quy token thô thành phần trăm quota tiết kiệm. Không dùng `main_eq` trong `usage.md` làm USD: helper repo dùng hệ số chung, trong khi dữ liệu này có cache write 1h và giá cache riêng của Sonnet 5.5.

## 7. Hướng xử lý sau số đo

1. **Ưu tiên runner + manifest:** bổ sung footprint/blocker, cấu hình worker kế thừa đúng ngay lúc spawn, xử lý sự kiện cũ và khóa/ack tất định. Đây là điều kiện để tránh các lượt Sonnet trong mẫu; model rẻ không tự sửa các lỗi này.
2. **Thử Jev ở lớp nhỏ:** chạy shadow cho SLOT và lựa chọn retry/escalate đã có phương án; gọi bằng runner, không để session task tự tạo request rồi đọc cả phản hồi.
3. **Đo giá trị riêng:** so runner hiện tại → runner với luật → runner với luật + Jev. Ghi usage Jev thật, fallback, trạng thái sau quyết định và lỗi phát sinh.
4. **Nếu cần tiết kiệm lớn hơn:** đo và tách việc cơ học trong task orchestrator trước. Ngân sách 200,86 triệu token cho thấy phạm vi đáng khảo sát; chưa biện minh cho việc thay planner, reviewer hoặc debugger bằng Jev.

## 8. Lệnh kiểm chứng

Đã chạy trong Docker, qua Makefile riêng của nghiên cứu:

```bash
make -f research_notes/jev-token-audit/Makefile audit summarize savings
```

Kết quả: mã thoát 0; phân hoạch episode S15 khớp tổng usage leader; mọi cache-write leader S15 có TTL xác định; không có session implementer trùng transcript. Sau khi bổ sung bảng nhạy cảm, đã chạy lại target `savings` thành công.

**Chưa chạy inference/replay Jev hoặc benchmark A/B, vì phiên này đo lịch sử và dựng kịch bản từ dữ liệu có sẵn.** Chưa có bằng chứng chất lượng hoặc mức tiết kiệm end-to-end khi dùng Jev. Không thay đổi workflow vận hành, source ứng dụng hoặc cấu hình model.
