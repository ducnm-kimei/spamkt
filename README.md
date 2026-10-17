# spamkt — Spa Marketing

Nền tảng SaaS multi-tenant giúp chuỗi spa chăm sóc khách qua Zalo: hộp chat Zalo tập trung, hồ sơ khách hàng, đặt lịch qua link, lịch làm việc KTV/bác sỹ, campaign tự động. Phase 1: Web + PWA; Phase 2: app React Native.

- Brief: [`docs/brief/brief-spa-marketing-2026-10-17.md`](docs/brief/brief-spa-marketing-2026-10-17.md)
- Quy tắc cho agent và bất biến nghiệp vụ: [`CLAUDE.md`](CLAUDE.md)
- Kiến trúc: [`docs/plan/architecture.md`](docs/plan/architecture.md) · Task hiện tại: [`docs/plan/tasks/S0.md`](docs/plan/tasks/S0.md)

## Cách dự án được làm

Code do luồng tự động **cook** thực hiện: Claude Code điều phối, Codex lập kế hoạch (chỉ đọc), agent Claude code trong git worktree, review bằng `code-review`, PR vào nhánh `dev`. Chủ dự án duyệt PR nhạy cảm và điều khiển từ app Claude trên điện thoại (Remote Control). Chi tiết: [`docs/plan/workflow/agent-workflow.md`](docs/plan/workflow/agent-workflow.md).

```bash
make cook-check       # kiểm tra claude, codex, gh, docker, python3
make cook T=S0        # chạy sprint S0 ở phiên nền "cook-S0", tự tiếp tục khi hết limit
make cook-status      # xem đang làm gì
```

Trên điện thoại: app Claude → mục Code → phiên **cook-S0** → nhắn `trạng thái`, `merge #12`, `sửa #12: …`, `dừng`, `tiếp tục`.
