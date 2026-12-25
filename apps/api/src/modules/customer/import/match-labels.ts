// Vietnamese text of the match import's downloaded lists (customer-import-match-spec.md §8). The
// screen has its own copy in apps/web/messages/vi.json (`customers.matchImport`).
import type {
  CustomerMatchField,
  CustomerMatchKind,
  CustomerMatchReason,
  CustomerMatchWarning,
} from '@spamkt/shared';

export const REASON_LABELS: Record<CustomerMatchReason, string> = {
  not_found: 'Không tìm thấy khách có mã, SĐT hoặc tên này',
  name_many: 'Nhiều khách trên hệ thống cùng tên này',
  name_conflict: 'Trùng tên nhưng khách đã có mã khác hoặc SĐT khác',
  name_duplicate_in_file: 'Tên bị lặp trong file',
  duplicate_in_file: 'Mã hoặc SĐT bị lặp trong file',
  name_mismatch: 'Mã hoặc SĐT khớp nhưng tên khác',
  code_many: 'Nhiều khách trên hệ thống cùng mã này',
  phone_many: 'Nhiều khách trên hệ thống cùng SĐT này',
  code_phone_conflict: 'Mã và SĐT thuộc hai khách khác nhau',
  customer_claimed_twice: 'Hai dòng trong file cùng khớp một khách',
  name_only: 'Tên gần giống, cần kiểm tra',
  row_invalid: 'Thiếu tên, hoặc thiếu cả mã và SĐT hợp lệ',
  changed: 'Khách đã thay đổi sau khi xem trước',
  lookup_waiting: 'Đang chờ tra SĐT trên Zalo',
  needs_review: 'Cần nhân viên chọn: gộp hay khách mới',
  zalo_not_found: 'SĐT không có Zalo, hoặc Zalo chặn tìm bằng SĐT',
  lookup_failed: 'Không tra được SĐT trên Zalo',
};
export const KIND_LABELS: Record<CustomerMatchKind, string> = {
  phone_name: 'SĐT và tên',
  code_name: 'Mã và tên',
  unique_name: 'Tên duy nhất',
  zalo_id: 'Đúng tài khoản Zalo',
  zalo_name: 'Tên Zalo duy nhất',
  staff: 'Nhân viên chọn',
  created: 'Khách mới',
};
export const FIELD_LABELS: Record<CustomerMatchField, string> = {
  customer_code: 'Mã KH',
  full_name: 'Họ tên',
  phone: 'SĐT',
  address: 'Địa chỉ',
  birth_date: 'Ngày sinh',
  gender: 'Giới tính',
};
export const WARNING_LABELS: Record<CustomerMatchWarning, string> = {
  phone_invalid: 'SĐT trong file không hợp lệ',
  field_invalid: 'Địa chỉ, ngày sinh hoặc giới tính trong file không hợp lệ',
  phone_taken: 'SĐT đang thuộc khách khác',
  zalo_renamed: 'Tên Zalo khác tên đang lưu, nên xem lại',
};
