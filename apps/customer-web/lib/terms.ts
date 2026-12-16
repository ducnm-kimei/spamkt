// Customer app terms bundled with the build, keyed by the version published for the spa. A version
// missing here is shown as unavailable rather than falling back to older text.

export interface TermsClause {
  title: string;
  body: string;
}

export interface TermsEntry {
  draft: boolean;
  clauses: TermsClause[];
}

export const TERMS: Record<string, TermsEntry> = {
  'draft-1': {
    draft: true,
    clauses: [
      {
        title: 'Ai xử lý dữ liệu.',
        body: '[Tên spa] thu thập và quyết định việc dùng dữ liệu của bạn trên app này.',
      },
      {
        title: 'Dữ liệu.',
        body: 'Họ tên, số điện thoại, tài khoản Zalo gắn với số đó, lịch hẹn, gói liệu trình; thiết bị nhận thông báo nếu bạn bật.',
      },
      {
        title: 'Mục đích.',
        body: 'Xác minh tài khoản, đặt và nhắc lịch, theo dõi liệu trình, chăm sóc bạn.',
      },
      {
        title: 'Liên kết hồ sơ.',
        body: 'Khi bạn xác minh số điện thoại, tài khoản được nối với hồ sơ cùng số tại spa. Nếu số này không còn là của bạn hoặc bạn thấy dữ liệu không phải của mình, hãy báo spa.',
      },
      {
        title: 'Dữ liệu da và sức khỏe.',
        body: 'Chỉ hiển thị khi bạn đồng ý riêng; bạn rút lại được. Mỗi lần xem được ghi lại.',
      },
      {
        title: 'Thông báo.',
        body: 'Mã xác thực và thông báo lịch được gửi qua Zalo. Thông báo trên điện thoại chỉ bật khi bạn cho phép.',
      },
      {
        title: 'Lưu trữ.',
        body: 'Dữ liệu được lưu tại Việt Nam.',
      },
      {
        title: 'Quyền của bạn.',
        body: 'Yêu cầu xem, sửa, xóa dữ liệu hoặc rút đồng ý bằng cách liên hệ spa.',
      },
      {
        title: 'Trách nhiệm của bạn.',
        body: 'Giữ kín mật khẩu và mã xác thực; không đưa mã cho người khác.',
      },
    ],
  },
};

export interface ResolvedTerms {
  version: string;
  draft: boolean;
  clauses: TermsClause[];
}

function withSpaName(text: string, spaName: string): string {
  return text.split('[Tên spa]').join(spaName);
}

export function termsFor(version: string | null, spaName: string): ResolvedTerms | null {
  if (version === null) return null;
  const entry = TERMS[version];
  if (entry === undefined) return null;
  return {
    version,
    draft: entry.draft,
    clauses: entry.clauses.map((clause) => ({
      title: withSpaName(clause.title, spaName),
      body: withSpaName(clause.body, spaName),
    })),
  };
}
