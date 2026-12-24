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
export const CUSTOMER_APP_TERMS_CURRENT_VERSION = '2026-12-19';

export const CUSTOMER_APP_TERMS: Readonly<Record<string, CustomerAppTermsEntry>> = {
  // Kept so tenants that already published draft-1 (and customers who accepted it) still render
  // until the owner publishes the official version. Not the current bundled version.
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
  '2026-12-19': {
    draft: false,
    clauses: [
      {
        title: 'Chấp nhận điều khoản.',
        body: 'Khi đăng ký tài khoản hoặc sử dụng app khách của [Tên spa], bạn xác nhận đã đọc, hiểu và đồng ý với Điều khoản sử dụng này, bao gồm cả nội dung bảo vệ dữ liệu cá nhân bên dưới. Nếu không đồng ý, bạn không đăng ký hoặc sử dụng app. Bạn cần đủ năng lực hành vi dân sự theo pháp luật; người chưa đủ 16 tuổi chỉ sử dụng app khi có sự đồng ý và giám sát của cha, mẹ hoặc người đại diện theo pháp luật.',
      },
      {
        title: 'Bên cung cấp và liên hệ.',
        body: 'App khách do [Tên spa] cung cấp và vận hành trên nền tảng kỹ thuật của nhà cung cấp dịch vụ. [Tên spa] là bên kiểm soát dữ liệu cá nhân đối với dữ liệu xử lý qua app. Thông tin liên hệ của [Tên spa] gồm tên, địa chỉ, số điện thoại/Zalo và các kênh liên hệ khác được công bố tại mục Cơ sở trong app và tại quầy giao dịch; vui lòng liên hệ các kênh đó để được hỗ trợ hoặc thực hiện quyền dữ liệu cá nhân.',
      },
      {
        title: 'Tài khoản và bảo mật.',
        body: 'Bạn đăng ký bằng số điện thoại của mình, xác minh bằng mã gửi qua Zalo của [Tên spa], đặt mật khẩu và cung cấp họ tên. Bạn chịu trách nhiệm về tính chính xác của thông tin, giữ kín mật khẩu, mã xác thực và không cho người khác sử dụng tài khoản. Khi phát hiện truy cập trái phép, hãy đổi mật khẩu và báo ngay cho [Tên spa]. [Tên spa] có thể tạm khóa phiên hoặc yêu cầu xác minh lại khi có dấu hiệu gian lận, rủi ro bảo mật hoặc vi phạm điều khoản.',
      },
      {
        title: 'Liên kết hồ sơ khách.',
        body: 'Khi bạn xác minh số điện thoại, tài khoản app được liên kết với hồ sơ khách cùng số điện thoại tại [Tên spa] (hoặc hồ sơ phù hợp theo tài khoản Zalo đã xác minh) để hiển thị lịch hẹn, liệu trình và thông tin chăm sóc của bạn. Nếu số điện thoại không còn là của bạn, bạn thấy dữ liệu không phải của mình hoặc phát sinh nhầm lẫn, hãy báo [Tên spa] để được hỗ trợ; bạn không tự ý sửa thông tin của người khác.',
      },
      {
        title: 'Dịch vụ trên app.',
        body: 'App cho phép xem thông tin cơ sở, dịch vụ, giá tham khảo (nếu [Tên spa] bật), đặt lịch, theo dõi lịch hẹn, liệu trình, đơn hàng và liên hệ cơ sở. Yêu cầu đặt lịch từ app ở trạng thái chờ duyệt cho đến khi [Tên spa] xác nhận; [Tên spa] có thể đề xuất giờ khác, từ chối hoặc hủy theo khả dụng và quy định dịch vụ. Giá, ưu đãi, việc sử dụng buổi liệu trình, đơn hàng và hoàn tiền (nếu có) áp dụng theo thông tin [Tên spa] công bố và thỏa thuận tại quầy; app không xử lý thanh toán trực tuyến.',
      },
      {
        title: 'Thông báo qua Zalo và thiết bị.',
        body: 'Để tài khoản và lịch hẹn hoạt động, [Tên spa] gửi mã xác minh và thông báo lịch hẹn qua tài khoản Zalo của [Tên spa] tới số điện thoại/Zalo bạn đã cung cấp. Bạn có thể bật thông báo đẩy trên thiết bị bằng cách cho phép quyền thông báo; khi không muốn nhận, bạn tắt trong cài đặt app hoặc thiết bị. [Tên spa] không gửi tin quảng cáo, khuyến mại qua app nếu chưa có sự đồng ý riêng; việc dùng Zalo còn chịu điều khoản và chính sách của nhà cung cấp Zalo.',
      },
      {
        title: 'Dữ liệu cá nhân được thu thập.',
        body: 'App thu thập: (a) họ tên, số điện thoại, mã/tài khoản Zalo gắn với số đó khi cần xác minh và liên kết hồ sơ, mật khẩu được lưu dưới dạng mã hóa một chiều, thời điểm và phiên bản điều khoản bạn đồng ý; (b) thông tin lịch hẹn, cơ sở, dịch vụ, trạng thái lịch, ghi chú bạn gửi, liệu trình, đơn hàng và khoản thanh toán [Tên spa] ghi nhận (nếu có); (c) dữ liệu da và sức khỏe như tình trạng da, dị ứng, chống chỉ định, chỉ số buổi, ghi chú, ảnh trước/sau nếu bạn đồng ý riêng; (d) mã thiết bị nhận thông báo đẩy khi bạn bật, địa chỉ IP, thông tin thiết bị/trình duyệt và nhật ký đăng nhập, bảo mật, audit cần thiết để vận hành, bảo vệ hệ thống; (e) cookie phiên đăng nhập HttpOnly và bản nháp đặt lịch trong bộ nhớ trình duyệt (chỉ gồm mã cơ sở, dịch vụ, thời gian, không chứa dữ liệu cá nhân).',
      },
      {
        title: 'Mục đích và căn cứ xử lý.',
        body: 'Dữ liệu được xử lý để: xác minh danh tính, tạo và bảo vệ tài khoản, liên kết hồ sơ khách, quản lý lịch hẹn và nhắc lịch, quản lý liệu trình, đơn hàng và chăm sóc khách hàng tại [Tên spa]; thực hiện nghĩa vụ pháp lý, audit, phòng chống gian lận và giải quyết tranh chấp; gửi thông báo đẩy khi bạn đồng ý và hiển thị dữ liệu da/sức khỏe khi bạn đồng ý riêng. Dữ liệu da/sức khỏe là dữ liệu cá nhân nhạy cảm và chỉ được xử lý cho mục đích chăm sóc, hiển thị theo sự đồng ý riêng của bạn. Nếu mục đích xử lý thay đổi, [Tên spa] sẽ thông báo và xin lại sự đồng ý theo pháp luật; [Tên spa] không bán dữ liệu cá nhân và không dùng dữ liệu cho mục đích ngoài các mục đích nêu trên khi chưa có căn cứ hợp pháp.',
      },
      {
        title: 'Cách thức xử lý và bảo mật.',
        body: 'Dữ liệu được thu thập qua app, qua tin nhắn Zalo của [Tên spa], hoặc do nhân viên [Tên spa] nhập trong quá trình phục vụ; lưu trữ dạng điện tử trên hệ thống có kiểm soát truy cập theo vai trò, cơ sở và phạm vi quyền. Dữ liệu nhạy cảm, phiên Zalo và mã xác thực được mã hóa; mỗi lần xem dữ liệu da/sức khỏe được ghi nhật ký audit. [Tên spa] áp dụng biện pháp quản lý, kỹ thuật phù hợp để ngăn truy cập, thu thập, sửa đổi hoặc tiết lộ trái phép và sẽ thông báo cho cơ quan có thẩm quyền, chủ thể bị ảnh hưởng theo thời hạn pháp luật khi xảy ra sự cố.',
      },
      {
        title: 'Chia sẻ dữ liệu.',
        body: '[Tên spa] chỉ chia sẻ dữ liệu trong phạm vi cần thiết: nhân viên có quyền và phạm vi phù hợp để phục vụ bạn; nhà cung cấp nền tảng, lưu trữ, bảo mật, gửi thông báo, hỗ trợ kỹ thuật theo hợp đồng và cam kết bảo mật; nhà cung cấp Zalo để gửi mã/thông báo và liên kết tài khoản; cơ quan nhà nước có thẩm quyền khi pháp luật yêu cầu; bên nhận trong trường hợp tổ chức lại, sáp nhập, chuyển nhượng có thông báo. [Tên spa] không bán, cho thuê hoặc đổi dữ liệu cá nhân để lấy lợi ích không liên quan đến dịch vụ.',
      },
      {
        title: 'Lưu trữ tại Việt Nam và chuyển dữ liệu xuyên biên giới.',
        body: 'Dữ liệu cá nhân được lưu trữ trên hệ thống đặt tại Việt Nam. Một số dịch vụ hạ tầng mạng, bảo mật, lưu trữ, thông báo đẩy hoặc nền tảng Zalo có thể xử lý dữ liệu ngoài lãnh thổ Việt Nam; trước khi chuyển dữ liệu cá nhân xuyên biên giới, [Tên spa] lập và gửi hồ sơ đánh giá tác động chuyển dữ liệu cá nhân xuyên biên giới theo quy định pháp luật; việc thông báo hoặc xin đồng ý được thực hiện khi pháp luật yêu cầu.',
      },
      {
        title: 'Thời gian lưu trữ, xóa và hủy.',
        body: 'Dữ liệu được lưu từ khi bạn tạo tài khoản, đặt lịch hoặc cung cấp cho [Tên spa] cho đến khi bạn xóa tài khoản/yêu cầu xóa hoặc khi hết thời hạn cần thiết cho mục đích xử lý. Sau đó dữ liệu sẽ được xóa, hủy hoặc khử nhận dạng, trừ dữ liệu phải lưu theo pháp luật (như chứng từ kế toán, hồ sơ dịch vụ, nhật ký audit, dữ liệu giải quyết tranh chấp) hoặc bản sao lưu kỹ thuật trong thời hạn ngắn theo quy trình. Khi nhận yêu cầu hợp lệ, [Tên spa] phản hồi trong 02 ngày làm việc và thực hiện trong thời hạn từ 10 đến 30 ngày tùy loại yêu cầu, có thể gia hạn một lần theo luật và thông báo lý do.',
      },
      {
        title: 'Quyền của bạn.',
        body: 'Bạn có quyền được biết về hoạt động xử lý; đồng ý hoặc không đồng ý; rút lại sự đồng ý; xem, chỉnh sửa hoặc yêu cầu chỉnh sửa; yêu cầu cung cấp, xóa, hạn chế xử lý hoặc phản đối xử lý; khiếu nại, tố cáo, khởi kiện, yêu cầu bồi thường thiệt hại và yêu cầu cơ quan có thẩm quyền bảo vệ dữ liệu cá nhân. Gửi yêu cầu tới [Tên spa] qua thông tin liên hệ tại mục 2; [Tên spa] có thể xác minh danh tính trước khi thực hiện. Rút lại sự đồng ý không làm mất hiệu lực việc xử lý đã thực hiện trước đó; việc không đồng ý hoặc rút lại đồng ý với dữ liệu không thiết yếu (như thông báo đẩy hoặc dữ liệu da/sức khỏe) không làm mất quyền dùng các chức năng cơ bản, nhưng có thể khiến chức năng tương ứng không khả dụng; nếu rút lại đồng ý với dữ liệu thiết yếu của tài khoản, [Tên spa] có thể không tiếp tục cung cấp tài khoản.',
      },
      {
        title: 'Dữ liệu da và sức khỏe.',
        body: 'Dữ liệu da và sức khỏe là dữ liệu cá nhân nhạy cảm. [Tên spa] chỉ ghi nhận, lưu trữ và xử lý dữ liệu này sau khi bạn đồng ý theo mẫu đồng ý tại cơ sở (đồng ý lưu dữ liệu da) và chỉ hiển thị cho bạn trong app khi bạn đồng ý riêng ở màn hình đồng ý xem dữ liệu; bạn có thể rút lại sự đồng ý xem dữ liệu bất cứ lúc nào trong mục Tài khoản, còn việc rút đồng ý lưu dữ liệu da thì liên hệ [Tên spa] theo mục 2. Mỗi lần xem được ghi nhật ký; nếu bạn rút lại đồng ý xem, app không hiển thị dữ liệu da/sức khỏe nữa; nếu rút lại đồng ý lưu dữ liệu, [Tên spa] ngừng xử lý cho mục đích tương ứng theo yêu cầu, trừ dữ liệu phải lưu theo pháp luật hoặc cần cho việc chăm sóc đã thực hiện trước đó.',
      },
      {
        title: 'Trẻ em và người cần giám hộ.',
        body: 'Người dưới 16 tuổi chỉ sử dụng app khi có sự đồng ý và giám sát của cha, mẹ hoặc người đại diện theo pháp luật; người đại diện thực hiện các quyền dữ liệu cá nhân thay người dưới 16 tuổi theo pháp luật. Việc công bố, tiết lộ thông tin đời sống riêng tư, bí mật cá nhân của trẻ em từ đủ 07 tuổi trở lên cần sự đồng ý của cả trẻ em và người đại diện theo pháp luật. [Tên spa] có thể yêu cầu xác nhận của người đại diện trước khi xử lý dữ liệu của trẻ em.',
      },
      {
        title: 'Trách nhiệm của [Tên spa] và giới hạn.',
        body: '[Tên spa] cung cấp thông tin dịch vụ trung thực, bảo vệ dữ liệu cá nhân theo pháp luật, tôn trọng quyền của bạn và thông báo khi có thay đổi quan trọng. App là công cụ hỗ trợ đặt lịch và tra cứu thông tin, không thay thế khám, chẩn đoán, điều trị y tế; trong trường hợp khẩn cấp hãy liên hệ cơ sở y tế hoặc đường dây cấp cứu. [Tên spa] không chịu trách nhiệm về sự cố do dịch vụ bên thứ ba như Zalo, nhà cung cấp mạng, thiết bị của bạn hoặc do bạn cung cấp sai thông tin; trong mọi trường hợp, trách nhiệm của [Tên spa] không loại trừ quyền lợi hợp pháp của người tiêu dùng theo pháp luật.',
      },
      {
        title: 'Hành vi bị cấm và chấm dứt.',
        body: 'Bạn không được dùng app để vi phạm pháp luật, xâm nhập trái phép, dò quét, tấn công, làm quá tải hệ thống, giả mạo người khác, thu thập dữ liệu của khách khác hoặc gửi nội dung trái pháp luật. [Tên spa] có thể tạm ngưng hoặc chấm dứt tài khoản, xóa nội dung vi phạm và báo cơ quan có thẩm quyền khi cần; bạn có thể ngừng sử dụng và yêu cầu xóa tài khoản bất cứ lúc nào theo mục 12 và 13.',
      },
      {
        title: 'Thay đổi điều khoản, sở hữu trí tuệ và giải quyết tranh chấp.',
        body: '[Tên spa] có thể ban hành phiên bản điều khoản mới với số phiên bản và ngày hiệu lực; nếu thay đổi bản chất mục đích xử lý dữ liệu hoặc phát sinh mục đích mới, [Tên spa] sẽ thông báo và xin lại sự đồng ý trước khi áp dụng. Phần mềm, thương hiệu, giao diện của app thuộc quyền của [Tên spa] hoặc bên cấp phép; bạn không được sao chép, sửa đổi, phân phối hoặc dịch ngược khi chưa được phép. Điều khoản này áp dụng pháp luật Việt Nam; các bên ưu tiên thương lượng, nếu không giải quyết được thì đưa ra cơ quan có thẩm quyền tại Việt Nam theo pháp luật, bảo đảm quyền của người tiêu dùng.',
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
