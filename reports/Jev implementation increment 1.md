# Triển khai Jev — đợt nền tảng đầu tiên

Ngày 12/12/2026 · nhánh `feat/wfcoc-jev` · base `3006c985` · tính năng mới mặc định **off**.

## Đã có code chạy và kiểm thử

1. **Đo usage dispatcher:** `--receipts` hoặc `WFC_RECEIPTS_DIR` ghi receipt riêng từng invocation/attempt, không bị mất khi log lần sau ghi đè. Không ghi prompt/nội dung trả lời. Giữ usage chưa biết là `null`, không giả thành 0. Telemetry lỗi không làm gọi lại model vừa chạy thành công.
2. **State/decision bền:** event chống trùng, khóa giữa process, ghi file atomic, kiểm revision, chỉ chấp nhận action trong tập được phép và ack riêng event. Xử lý SLOT không làm mất FIX khác.
3. **Context compiler độc lập:** kiểm prompt/input theo hash và path, giữ nguyên yêu cầu đã duyệt, ghép facts có tên, giới hạn 9 KiB. Thiếu/lệch input hoặc quá budget thì từ chối, không đoán hoặc cắt chỉ dẫn. Chưa nối compiler vào vòng đời phase tự động.
4. **Client TypeSafe:** dùng Choice API chính thức, giới hạn snapshot/response/timeout, kiểm choice/confidence/probabilities/usage, có abstain và không tự retry POST trả phí.
5. **Task model assessment:** dispatcher và phase wrapper dùng cùng engine; Jev chọn profile theo brief của task. Mode shadow ghi lựa chọn nhưng chạy policy cũ; active áp dụng lựa chọn hợp lệ. Scope/policy/suitability đổi thì không dùng assessment cũ. Task/phase không đổi dùng cache, không gọi Jev lại.
6. **Ràng buộc model:** catalog đăng ký đủ bảy route. Bốn route đã nối backend hiện có: Flash, GLM, Sonnet, Opus. Haiku không được code; review và Opus bắt buộc vẫn theo policy. OpenAI SOL, xingchi reserve và Haiku mở rộng chưa được bật do còn việc provider/qualification.
7. **Bảo vệ workflow:** hook chặn agent cook sửa policy/router/engine Jev. Key TypeSafe không truyền vào worker Claude hoặc wrapper OpenCode. Không có config target nào được tự bật trong phiên triển khai.

Nguồn và cách dùng: `scripts/wfcoc/jev/README.md`.

## Lệnh đã thêm

```sh
make wfcoc-jev-test
make wfcoc-jev-config T=<task> MODE=off
make wfcoc-jev-status T=<task>
```

Cấu hình ở worktree đang gọi. Chỉ scope `model`/`code_model` có executor; CLI từ chối bật scope callback chưa triển khai. Status công bố rõ `autonomous_callbacks: false`, `native_task_resume: false`.

## Bằng chứng kiểm chứng

- `TMPDIR=/tmp/opencode make wfcoc-test`: đã thấy đỏ vì dispatcher chưa hỗ trợ receipt/assessment, router bỏ qua lựa chọn Jev, context/store chưa có hành vi; sau triển khai các test đã xanh.
- Các test bảo vệ key đã thấy đỏ trên cả dispatcher/phase launch trước khi sửa. Test bảo vệ wfcoc policy trong cook đã thấy đỏ trước khi mở rộng guard.
- `PYTHONWARNINGS=ignore::ResourceWarning TMPDIR=/tmp/opencode make hooks-test`: **206 Python test pass** (29 hook, 6 risk, 119 workflow-stable, 52 wfcoc), toàn bộ shell suite phase/backend/tick/sandbox/dispatch/wrapper/resource/result pass, exit 0. Chỉ ẩn ResourceWarning đã có trong fixture cũ, không bỏ test/hook.
- Sau khi siết thêm kiểm tra lý do thất bại của các test âm: `TMPDIR=/tmp/opencode make wfcoc-jev-test`: **32 test pass**.
- `bash -n` dispatcher, phase wrapper, shared phase helper và phase shell tests: pass.
- `git diff --check`: pass.

Không chạy Jev/model trả phí, benchmark E0/E1 hoặc test sản phẩm/Zalo thật. Không có bằng chứng tiết kiệm token thực tế ở đợt này.

## Phần còn lại của plan v1.2

- Hoàn thiện accounting tự động của coordinator và truyền đủ component usage OpenCode từ JSON gốc.
- Nối riêng auth/provider OpenAI SOL, ledger hết hạn mức và xingchi dự phòng cuối; đánh giá chất lượng/giá theo nguồn.
- Controller sở hữu job, thi hành action Jev, truyền config xuống lane và selective event acknowledgement trên runner.
- Giữ/resume native task session, cleanup chọn lọc và cộng dồn budget qua các lượt CLI.
- Planning barrier/aggregation, tự chuyển phase/review/gate và sửa plan có mục tiêu.
- Shadow replay/canary có model thật và đối chứng toàn luồng.

**Đây là đợt đầu triển khai nền tảng và chọn model, chưa phải hoàn tất workflow Jev.** Luồng handoff task hiện tại chưa được đổi; bước tiếp theo là tích hợp vòng đời job/coordinator theo P3/P4 của bản chốt, sau khi review phần nền tảng.
