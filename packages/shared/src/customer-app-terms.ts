// Customer app terms bundled with the build, keyed by the version published for the spa. Shared by
// the customer app (rendering and register consent) and the staff settings page (preview and
// publication) so both always show the exact same text. A version missing here is shown as
// unavailable rather than falling back to older text.

export interface CustomerAppTermsClause {
  readonly title: string;
  readonly body: string;
}

export interface CustomerAppTermsEntry {
  readonly draft: boolean;
  readonly clauses: readonly CustomerAppTermsClause[];
}

/** The version the staff "publish terms" action publishes and the customer app can render. */
export const CUSTOMER_APP_TERMS_CURRENT_VERSION = 'draft-1';

export const CUSTOMER_APP_TERMS: Readonly<Record<string, CustomerAppTermsEntry>> = {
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

export interface ResolvedCustomerAppTerms {
  readonly version: string;
  readonly draft: boolean;
  readonly clauses: CustomerAppTermsClause[];
}

function withSpaName(text: string, spaName: string): string {
  return text.split('[Tên spa]').join(spaName);
}

export function customerAppTermsFor(
  version: string | null,
  spaName: string,
): ResolvedCustomerAppTerms | null {
  if (version === null) return null;
  if (!Object.hasOwn(CUSTOMER_APP_TERMS, version)) return null;
  const entry = CUSTOMER_APP_TERMS[version];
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
