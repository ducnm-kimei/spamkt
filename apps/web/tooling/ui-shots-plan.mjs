import {
  BOOKING_EXACT_FIXTURE_TOKEN,
  BOOKING_FIXTURE_TOKEN,
  BOOKING_PROPOSAL_FIXTURE_TOKEN,
  INBOX_FIXTURE_CONVERSATION_ID,
} from './ui-shots-fixtures.mjs';
import {
  APPOINTMENT_CONFIRMED_FIXTURE_ID,
  APPOINTMENT_FIXTURE_ID,
  APPOINTMENTS_FIXTURE_DATE,
} from './ui-shots-appointments-fixtures.mjs';
import { PORTAL_ME_PACKAGE_ID } from './ui-shots-portal-me-fixtures.mjs';
import { SCHEDULE_FIXTURE_DATE } from './ui-shots-schedule-fixtures.mjs';
import { CONSUMPTION_FIXTURE_APPOINTMENT_ID } from './ui-shots-appointment-consumption-fixtures.mjs';
import { REPORT_FIXTURE_FROM, REPORT_FIXTURE_TO } from './ui-shots-overview-fixtures.mjs';
import { ROLE_FIXTURE_ID, STAFF_FIXTURE_ID } from './ui-shots-staff-fixtures.mjs';
import { PLATFORM_FIXTURE_TENANT_ID } from './ui-shots-platform-fixtures.mjs';
import { CAMPAIGN_FIXTURE_ID, SEGMENT_FIXTURE_ID } from './ui-shots-campaign-fixtures.mjs';
import {
  CUSTOMER_EMPTY_FIXTURE_ID,
  CUSTOMER_ERROR_FIXTURE_ID,
  CUSTOMER_FIXTURE_ID,
} from './ui-shots-customers-fixtures.mjs';
import {
  PORTAL_FIXTURE_BRANCH_ID,
  PORTAL_FIXTURE_PACKAGE_ID,
  PORTAL_FIXTURE_SERVICE_ID,
} from './ui-shots-portal-public-fixtures.mjs';

// Pure screenshot planning: credentials are reduced to a boolean and never returned.
/** @typedef {{side: 'product' | 'demo' | 'both', selector?: string, role?: 'button', name?: string, maxWidth?: number, fill?: string}} ShotStep */
/** @typedef {{id: string, productPath: string, demoHash: string | null, auth: string, host?: 'platform', note: string, fixture?: 'inbox' | 'booking' | 'appointments' | 'appointmentConsumption' | 'myDayConsumption' | 'schedule' | 'settings' | 'overview' | 'shifts' | 'platform' | 'campaign' | 'customers' | 'walkIn' | 'retail' | 'portalMeGuest' | 'portalMeBook' | 'portalMeTaken' | 'portalMeEmpty' | 'portalMeAccount' | 'portalMeTreatments' | 'portalMeTreatmentsEmpty' | 'portalMeTreatmentsError' | 'portalMeConsent' | 'portalMeClinicalLocked' | 'portalMeClinical' | 'portalMeHome' | 'portalMeHomePhase2' | 'portalMeAccountPhase2' | 'portalBrandA' | 'portalBrandB' | 'portalEmpty' | 'portalError' | 'portalOff' | 'portalSettingsA' | 'portalSettingsB' | 'portalSettingsEmpty' | 'portalSettingsError' | 'staffDetail', steps?: ShotStep[], waitFor?: string}} ShotRoute */

/** @param {ShotStep} step */
export function validateShotStep(step) {
  if (step.fill === undefined) return;
  if (
    !/^(?:input|textarea)(?:\[[^\]\r\n]+\])*$/.test(step.selector ?? '') ||
    !['Khách mẫu', '0900000000'].includes(step.fill)
  ) {
    throw new Error('Fill steps require an input or textarea and an approved fake value');
  }
}

/** @type {ShotStep[]} */
const retailCartSteps = [
  { side: 'product', selector: 'input[role=combobox]', fill: 'Khách mẫu' },
  { side: 'product', selector: '[role=option]:has-text("Khách mẫu A")' },
  { side: 'product', selector: '[role=option]:has-text("Serum mẫu")' },
  { side: 'product', selector: '[role=tab]:has-text("Dịch vụ")' },
  { side: 'product', selector: '[role=option]:has-text("Peel da mẫu")' },
];
/** @type {ShotStep[]} */
const bookingTimeSteps = [
  { side: 'both', selector: 'input[type="radio"]' },
  { side: 'product', role: 'button', name: '^Tiếp tục' },
  { side: 'demo', selector: 'button[type="submit"]' },
];
/** @type {ShotStep[]} */
const bookingInformationSteps = [
  ...bookingTimeSteps,
  { side: 'product', selector: 'ul li button' },
  { side: 'demo', selector: '.slots button:not([disabled])' },
  // Unlike the product, the demo advances only when its time form is submitted.
  { side: 'demo', selector: 'button[type="submit"]' },
];
/** @type {ShotStep[]} */
const bookingThanksSteps = [
  ...bookingInformationSteps,
  { side: 'demo', selector: 'input[required]', fill: 'Khách mẫu' },
  { side: 'demo', selector: 'input[inputmode="tel"]', fill: '0900000000' },
  { side: 'both', selector: 'input[type="checkbox"]' },
  { side: 'product', role: 'button', name: '^Xác nhận đặt lịch' },
  { side: 'demo', selector: 'button[type="submit"]' },
];
const bookingStepNote = 'dữ liệu giả; đếm ngược giữ chỗ lệch vài giây giữa các lần chụp';
/** @type {ShotStep[]} */
const inboxPanelSteps = [
  { side: 'demo', selector: '.conversation' },
  { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 },
];

/** @type {ReadonlyArray<Readonly<ShotRoute>>} */
export const routes = Object.freeze(
  /** @type {ShotRoute[]} */ ([
    { id: 'login', productPath: '/dang-nhap', demoHash: '#/login', auth: 'none', note: '' },
    ...[
      { id: 'khach-trang-chu', productPath: '/khach/' },
      { id: 'khach-lieu-trinh', productPath: '/khach/lieu-trinh' },
      { id: 'khach-lich-hen', productPath: '/khach/lich-hen' },
      { id: 'khach-tai-khoan', productPath: '/khach/tai-khoan' },
    ].map((route) => ({
      ...route,
      demoHash: null,
      auth: 'none',
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    })),
    {
      id: 'khach-dang-nhap',
      productPath: '/khach/dang-nhap',
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      note: 'không có trong demo',
    },
    {
      id: 'khach-dang-ky',
      productPath: '/khach/dang-nhap',
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [{ side: 'product', role: 'button', name: '^Đăng ký' }],
      note: 'không có trong demo',
    },
    {
      id: 'khach-dieu-khoan',
      productPath: '/khach/dieu-khoan',
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      note: 'không có trong demo',
    },
    {
      id: 'activation',
      productPath: '/kich-hoat',
      demoHash: '#/login',
      auth: 'none',
      note: 'không có token: thẻ link hết hiệu lực',
    },
    {
      id: 'reset',
      productPath: '/dat-lai-mat-khau',
      demoHash: '#/login',
      auth: 'none',
      note: 'như activation',
    },
    {
      id: 'account',
      productPath: '/tai-khoan',
      demoHash: null,
      auth: 'tenant',
      note: 'không có trong demo',
    },
    { id: 'inbox', productPath: '/hop-chat', demoHash: '#/chat', auth: 'tenant', note: '' },
    {
      id: 'dat-lich',
      productPath: `/dat-lich/${BOOKING_FIXTURE_TOKEN}`,
      demoHash: '#/book/q1',
      auth: 'none',
      fixture: 'booking',
      steps: [],
      note: 'dữ liệu giả; lệch cố ý với demo: tên tenant thay LAVENDER, không ô SĐT trống',
    },
    ...[
      { id: 'dat-lich-gio', steps: [...bookingTimeSteps] },
      { id: 'dat-lich-thong-tin', steps: [...bookingInformationSteps] },
      { id: 'dat-lich-cam-on', steps: [...bookingThanksSteps] },
    ].map((route) => ({
      ...route,
      productPath: `/dat-lich/${BOOKING_FIXTURE_TOKEN}`,
      demoHash: '#/book/q1',
      auth: 'none',
      fixture: /** @type {const} */ ('booking'),
      note: bookingStepNote,
    })),
    {
      id: 'dat-lich-de-xuat',
      productPath: `/dat-lich/${BOOKING_PROPOSAL_FIXTURE_TOKEN}`,
      demoHash: null,
      auth: 'none',
      fixture: 'booking',
      steps: [],
      note: 'dữ liệu giả',
    },
    {
      id: 'dat-lich-gio-chinh-xac',
      productPath: `/dat-lich/${BOOKING_EXACT_FIXTURE_TOKEN}`,
      demoHash: null,
      auth: 'none',
      fixture: 'booking',
      steps: [
        { side: 'product', selector: 'input[type="radio"]' },
        { side: 'product', role: 'button', name: '^Tiếp tục' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'inbox-data',
      productPath: '/hop-chat',
      demoHash: '#/chat',
      auth: 'tenant',
      fixture: 'inbox',
      steps: [],
      note: 'dữ liệu giả của công cụ chụp',
    },
    {
      id: 'inbox-thread',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: '#/chat',
      auth: 'tenant',
      fixture: 'inbox',
      steps: [{ side: 'demo', selector: '.conversation' }],
      note: 'như inbox-data',
    },
    {
      id: 'inbox-panel',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: '#/chat',
      auth: 'tenant',
      fixture: 'inbox',
      steps: inboxPanelSteps,
      note: 'sheet/hộp thoại thông tin khách dưới 1100 px',
    },
    {
      id: 'inbox-appointments',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: '#/chat',
      auth: 'tenant',
      fixture: 'inbox',
      steps: inboxPanelSteps,
      note: 'thẻ lịch hẹn sắp tới; giờ tính theo đồng hồ khi chụp',
    },
    {
      id: 'inbox-portal-code',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'inbox',
      steps: [
        { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 },
        { side: 'product', role: 'button', name: '^Gửi mã app khách' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'inbox-portal-code-sent',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'inbox',
      steps: [
        { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 },
        { side: 'product', role: 'button', name: '^Gửi mã app khách' },
        { side: 'product', role: 'button', name: '^Gửi mã$' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'inbox-portal-code-reveal',
      productPath: `/hop-chat/${INBOX_FIXTURE_CONVERSATION_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'inbox',
      steps: [
        { side: 'both', role: 'button', name: '^Thông tin khách', maxWidth: 1100 },
        { side: 'product', role: 'button', name: '^Gửi mã app khách' },
        { side: 'product', role: 'button', name: '^Gửi mã$' },
        { side: 'product', role: 'button', name: '^Xem mã$' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'lich-hen-ngay',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}`,
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'appointments',
      steps: [],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-hen-tuan',
      productPath: `/lich-hen?tab=tuan&date=${APPOINTMENTS_FIXTURE_DATE}`,
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'appointments',
      steps: [{ side: 'demo', role: 'button', name: '^Theo tuần' }],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-hen-cho-duyet',
      productPath: '/lich-hen?tab=cho-duyet',
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'appointments',
      steps: [{ side: 'demo', role: 'button', name: '^Chờ duyệt' }],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-hen-chi-tiet',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${APPOINTMENT_FIXTURE_ID}`,
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'appointments',
      steps: [{ side: 'demo', selector: '.appointment-block' }],
      note: 'dữ liệu giả; ngày cố định; sheet chi tiết',
    },
    {
      id: 'lich-hen-form',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}`,
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'appointments',
      steps: [{ side: 'both', role: 'button', name: '^Tạo lịch hẹn' }],
      note: 'dữ liệu giả; ngày cố định; form tạo lịch, trống',
    },
    {
      id: 'lich-hen-tai-quay',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}`,
      demoHash: '#/appointments',
      auth: 'tenant',
      fixture: 'walkIn',
      steps: [
        { side: 'product', role: 'button', name: '^Khách đến, dùng dịch vụ' },
        { side: 'demo', role: 'button', name: '^Tạo lịch hẹn' },
      ],
      note: 'demo không có màn này, đối chiếu form tạo lịch; dữ liệu giả; hộp thoại tại quầy, chưa chọn khách',
    },
    {
      id: 'lich-hen-form-gio-chinh-xac',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${APPOINTMENT_CONFIRMED_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'appointments',
      steps: [
        { side: 'product', role: 'button', name: '^Sửa lịch' },
        { side: 'product', selector: 'input[type="time"]', maxWidth: 1100 },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'lich-hen-xuat-vat-tu',
      productPath: `/lich-hen?tab=ngay&date=${APPOINTMENTS_FIXTURE_DATE}&id=${CONSUMPTION_FIXTURE_APPOINTMENT_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'appointmentConsumption',
      steps: [],
      note: 'không có trong demo; dữ liệu giả; sheet chi tiết lịch đang làm với mục vật tư',
    },
    {
      id: 'lich-lam-viec-ngay',
      productPath: `/lich-lam-viec?tab=ngay&date=${SCHEDULE_FIXTURE_DATE}`,
      demoHash: '#/shifts',
      auth: 'tenant',
      fixture: 'schedule',
      steps: [],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-lam-viec-tuan',
      productPath: `/lich-lam-viec?tab=tuan&date=${SCHEDULE_FIXTURE_DATE}`,
      demoHash: '#/shifts',
      auth: 'tenant',
      fixture: 'schedule',
      steps: [],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-lam-viec-nguoi',
      productPath: `/lich-lam-viec?tab=nguoi&date=${SCHEDULE_FIXTURE_DATE}`,
      demoHash: '#/shifts',
      auth: 'tenant',
      fixture: 'schedule',
      steps: [],
      note: 'dữ liệu giả; ngày cố định',
    },
    {
      id: 'tong-quan',
      productPath: '/',
      demoHash: '#/',
      auth: 'tenant',
      fixture: 'overview',
      steps: [],
      note: 'dữ liệu giả; ngày cố định; demo có hero, biểu đồ, danh sách mà sản phẩm chưa có',
    },
    {
      id: 'bao-cao',
      productPath: `/bao-cao?from=${REPORT_FIXTURE_FROM}&to=${REPORT_FIXTURE_TO}`,
      demoHash: '#/reports',
      auth: 'tenant',
      fixture: 'overview',
      steps: [],
      note: 'dữ liệu giả; khoảng ngày cố định',
    },
    {
      id: 'lich-cua-toi',
      productPath: '/lich-cua-toi',
      demoHash: null,
      auth: 'tenant',
      fixture: 'shifts',
      steps: [],
      note: 'không có trong demo; dữ liệu giả; ngày cố định',
    },
    {
      id: 'lich-cua-toi-xuat-vat-tu',
      productPath: '/lich-cua-toi',
      demoHash: null,
      auth: 'tenant',
      fixture: 'myDayConsumption',
      steps: [{ side: 'product', role: 'button', name: '^Ghi vật tư đã dùng' }],
      note: 'không có trong demo; dữ liệu giả; KTV ghi vật tư từ lịch của mình, không lưu',
    },
    {
      id: 'cai-dat-ca-lam',
      productPath: '/cai-dat/ca-lam',
      demoHash: null,
      auth: 'tenant',
      fixture: 'shifts',
      steps: [],
      note: 'không có trong demo (demo chỉ có lưới #/shifts); dữ liệu giả',
    },
    {
      id: 'campaign',
      productPath: '/campaign',
      demoHash: '#/campaigns',
      auth: 'tenant',
      fixture: 'campaign',
      steps: [],
      note: 'dữ liệu giả',
    },
    {
      id: 'campaign-chi-tiet',
      productPath: `/campaign/${CAMPAIGN_FIXTURE_ID}`,
      demoHash: '#/campaigns',
      auth: 'tenant',
      fixture: 'campaign',
      steps: [{ side: 'demo', role: 'button', name: '^Xem chi tiết' }],
      note: 'dữ liệu giả; sản phẩm là trang, demo là hộp thoại',
    },
    {
      id: 'campaign-su-kien',
      productPath: '/campaign?loai=su-kien',
      demoHash: '#/campaigns',
      auth: 'tenant',
      fixture: 'campaign',
      steps: [],
      note: 'dữ liệu giả; tab Sự kiện; demo chỉ có danh sách chung',
    },
    {
      id: 'campaign-drip',
      productPath: '/campaign/0199f000-0000-7000-8000-00000000c107',
      demoHash: null,
      auth: 'tenant',
      fixture: 'campaign',
      steps: [],
      note: 'không có trong demo; dữ liệu giả; chuỗi drip, sơ đồ bước',
    },
    {
      id: 'campaign-bao-cao',
      productPath: '/campaign/0199f000-0000-7000-8000-00000000c105',
      demoHash: null,
      auth: 'tenant',
      fixture: 'campaign',
      steps: [],
      note: 'không có trong demo; dữ liệu giả; báo cáo của campaign đã xong',
    },
    {
      id: 'campaign-tao',
      productPath: '/campaign/moi',
      demoHash: '#/campaigns',
      auth: 'tenant',
      fixture: 'campaign',
      steps: [{ side: 'demo', role: 'button', name: '^Tạo campaign' }],
      note: 'dữ liệu giả; bước 1; demo điền sẵn tên',
    },
    {
      id: 'campaign-segment',
      productPath: `/campaign/segment?sua=${SEGMENT_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'campaign',
      steps: [{ side: 'product', role: 'button', name: '^Xem số khách' }],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'campaign-segment-chon-tay',
      productPath: '/campaign/segment?sua=0199f000-0000-7000-8000-00000000c203',
      demoHash: null,
      auth: 'tenant',
      fixture: 'campaign',
      steps: [{ side: 'product', role: 'button', name: '^Xem số khách' }],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-campaign',
      productPath: '/cai-dat/campaign',
      demoHash: null,
      auth: 'tenant',
      fixture: 'campaign',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'khach-nhap',
      productPath: '/khach-hang',
      demoHash: '#/customers',
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', role: 'button', name: '^Nhập' }],
      note: 'dữ liệu giả; hộp thoại nhập; demo là danh sách, chưa có nhập',
    },
    {
      id: 'khach-xuat',
      productPath: '/khach-hang',
      demoHash: '#/customers',
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', role: 'button', name: '^Xuất' }],
      note: 'dữ liệu giả; hộp thoại xuất; demo là danh sách, chưa có xuất',
    },
    {
      id: 'ho-so-nhan-zalo',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', role: 'button', name: '^Nhắn Zalo' }],
      note: 'không có trong demo; dữ liệu giả; hộp thoại Nhắn Zalo',
    },
    {
      id: 'khach-tim-zalo',
      productPath: '/khach-hang',
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: 'input[type="search"]', fill: '0900000000' },
        { side: 'product', role: 'button', name: '^Tìm trên Zalo' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại Tìm trên Zalo',
    },
    {
      id: 'ho-so-campaign',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Lịch sử")' }],
      note: 'không có trong demo; dữ liệu giả; tab Lịch sử với mục Campaign',
    },
    {
      id: 'ho-so-app-khach',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ho-so-app-khach-ma',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', role: 'button', name: '^Cấp mã' },
        { side: 'product', role: 'button', name: '^Tạo mã$' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ho-so-app-khach-xem-ma',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', role: 'button', name: '^Cấp mã' },
        { side: 'product', role: 'button', name: '^Tạo mã$' },
        { side: 'product', role: 'button', name: '^Xem mã$' },
      ],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ho-so-don-thu',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Đơn & thu")' }],
      note: 'không có trong demo; dữ liệu giả; tab Đơn & thu',
    },
    {
      id: 'ho-so-tao-don',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Đơn & thu")' },
        { side: 'product', selector: 'button:has-text("Tạo đơn")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại tạo đơn',
    },
    {
      id: 'ho-so-thu-tien',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Đơn & thu")' },
        { side: 'product', selector: 'button:has-text("Thu tiền")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại thu tiền',
    },
    {
      id: 'ho-so-lieu-trinh',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Liệu trình")' }],
      note: 'không có trong demo; dữ liệu giả; tab Liệu trình',
    },
    {
      id: 'ho-so-lieu-trinh-trong',
      productPath: `/khach-hang/${CUSTOMER_EMPTY_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Liệu trình")' }],
      note: 'không có trong demo; dữ liệu giả; tab Liệu trình, chưa có gói',
    },
    {
      id: 'ho-so-lieu-trinh-loi',
      productPath: `/khach-hang/${CUSTOMER_ERROR_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Liệu trình")' }],
      note: 'không có trong demo; dữ liệu giả; tab Liệu trình, lỗi tải',
    },
    {
      id: 'ho-so-tao-goi',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', selector: 'button:has-text("Tạo gói")' },
        { side: 'product', selector: 'button:has-text("Thêm dịch vụ")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại tạo gói liệu trình',
    },
    {
      id: 'ho-so-sua-goi',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', selector: 'button:has-text("Sửa")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại sửa gói liệu trình',
    },
    {
      id: 'ho-so-tru-buoi',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', selector: 'button:has-text("Trừ 1 buổi")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại trừ 1 buổi',
    },
    {
      id: 'ho-so-hoan-buoi',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', selector: 'button:has-text("Hoàn 1 buổi")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại hoàn 1 buổi',
    },
    {
      id: 'ho-so-huy-goi',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', selector: 'button:has-text("Hủy gói")' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại hủy gói',
    },
    {
      id: 'ho-so-tai-quay',
      productPath: `/khach-hang/${CUSTOMER_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'walkIn',
      steps: [
        { side: 'product', selector: '[role=tab]:has-text("Liệu trình")' },
        { side: 'product', role: 'button', name: '^Khách đến, dùng dịch vụ' },
        { side: 'product', selector: 'dialog[open] input[type="radio"]:not([disabled])' },
      ],
      note: 'không có trong demo; dữ liệu giả; hộp thoại tại quầy, đã chọn dòng gói',
    },
    {
      id: 'khach-dang-no',
      productPath: '/khach-hang',
      demoHash: null,
      auth: 'tenant',
      fixture: 'customers',
      steps: [{ side: 'product', selector: 'button:has-text("Đang nợ")' }],
      note: 'không có trong demo; dữ liệu giả; danh sách khách đang nợ',
    },
    {
      id: 'ban-le',
      productPath: '/ban-le',
      demoHash: null,
      auth: 'tenant',
      fixture: 'retail',
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ban-le-gio-hang',
      productPath: '/ban-le',
      demoHash: null,
      auth: 'tenant',
      fixture: 'retail',
      steps: retailCartSteps,
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ban-le-bien-lai',
      productPath: '/ban-le',
      demoHash: null,
      auth: 'tenant',
      fixture: 'retail',
      steps: [...retailCartSteps, { side: 'product', selector: 'button:text-is("Tạo đơn")' }],
      waitFor: 'h2:has-text("Đã tạo đơn")',
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'ban-le-don-gan-day',
      productPath: '/ban-le',
      demoHash: null,
      auth: 'tenant',
      fixture: 'retail',
      steps: [{ side: 'product', selector: '[role=tab]:has-text("Đơn gần đây")' }],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'customers',
      productPath: '/khach-hang',
      demoHash: '#/customers',
      auth: 'tenant',
      note: '',
    },
    { id: 'staff', productPath: '/nhan-vien', demoHash: '#/staff', auth: 'tenant', note: '' },
    {
      id: 'roles',
      productPath: '/vai-tro',
      demoHash: '#/staff',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(2)' }],
      note: '',
    },
    { id: 'settings', productPath: '/cai-dat', demoHash: '#/settings', auth: 'tenant', note: '' },
    {
      id: 'cai-dat-app-khach',
      productPath: '/cai-dat/app-khach-hang',
      demoHash: '#/settings',
      auth: 'tenant',
      fixture: 'portalSettingsA',
      note: 'tab mới; dữ liệu giả; demo Settings không có tab App khách hàng: so khung và token',
    },
    {
      id: 'kho-san-pham',
      productPath: '/kho/san-pham',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [],
      note: 'dữ liệu giả; danh sách sản phẩm',
    },
    {
      id: 'kho-san-pham-import',
      productPath: '/kho/san-pham',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'product', role: 'button', name: '^Nhập từ Excel' }],
      note: 'dữ liệu giả; dialog nhập sản phẩm + tồn đầu kỳ, trạng thái chọn file; không có trong demo',
    },
    {
      id: 'kho-ton',
      productPath: '/kho/ton',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'demo', role: 'button', name: '^Tồn kho' }],
      note: 'dữ liệu giả; tồn kho theo lô',
    },
    {
      id: 'kho-phieu',
      productPath: '/kho/phieu',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'demo', role: 'button', name: '^Phiếu kho' }],
      note: 'dữ liệu giả; danh sách phiếu kho',
    },
    {
      id: 'kho-dinh-muc',
      productPath: '/kho/dinh-muc',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'demo', role: 'button', name: '^Dịch vụ' }],
      note: 'dữ liệu giả; định mức dịch vụ',
    },
    {
      id: 'kho-dinh-muc-sua',
      productPath: '/kho/dinh-muc',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [
        { side: 'product', role: 'button', name: '^Sửa định mức' },
        { side: 'demo', role: 'button', name: '^Dịch vụ' },
        { side: 'demo', role: 'button', name: '^Định mức tiêu hao' },
      ],
      note: 'dữ liệu giả; chỉ mở trình sửa định mức, không lưu',
    },
    ...[
      { id: 'kho-don-dat-hang', productPath: '/kho/don-dat-hang', steps: [] },
      {
        id: 'kho-don-dat-hang-chi-tiet',
        productPath: '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702',
        steps: [],
      },
      {
        id: 'kho-don-dat-hang-nhap',
        productPath: '/kho/don-dat-hang',
        steps: [{ side: 'product', role: 'button', name: '^Tạo nháp' }],
      },
      {
        id: 'kho-don-dat-hang-huy',
        productPath: '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c701',
        steps: [{ side: 'product', role: 'button', name: '^Hủy đơn' }],
      },
      {
        id: 'kho-don-dat-hang-dong-thieu',
        productPath: '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702',
        steps: [{ side: 'product', role: 'button', name: '^Đóng thiếu' }],
      },
      {
        id: 'kho-don-dat-hang-nhan',
        productPath: '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000c702',
        steps: [{ side: 'product', role: 'button', name: '^Nhận hàng' }],
      },
    ].map((route) => ({
      ...route,
      steps: /** @type {ShotStep[]} */ (route.steps),
      demoHash: null,
      auth: 'tenant',
      fixture: /** @type {const} */ ('settings'),
      note: 'không có trong demo; dữ liệu giả; chỉ mở hộp thoại, không gửi',
    })),
    ...[
      {
        id: 'kho-don-dat-hang-loi',
        productPath: '/kho/don-dat-hang?id=0199f000-0000-7000-8000-00000000ffff',
        steps: [],
      },
      { id: 'kho-canh-bao', productPath: '/kho/canh-bao', steps: [] },
      {
        id: 'kho-canh-bao-sap-het-han',
        productPath: '/kho/canh-bao?kind=expiring',
        steps: [],
      },
      {
        id: 'kho-canh-bao-het-han',
        productPath: '/kho/canh-bao?kind=expired',
        steps: [],
      },
      {
        id: 'kho-canh-bao-can-xu-ly',
        productPath: '/kho/canh-bao?kind=pending',
        steps: [],
      },
      {
        id: 'kho-canh-bao-bo-qua',
        productPath: '/kho/canh-bao?kind=pending',
        steps: [{ side: 'product', role: 'button', name: '^Bỏ qua' }],
      },
      {
        id: 'kho-canh-bao-rong',
        productPath: '/kho/canh-bao?kind=expired&warehouseId=0199f000-0000-7000-8000-00000000c722',
        steps: [],
      },
      { id: 'kho-cai-dat', productPath: '/kho/cai-dat', steps: [] },
      {
        id: 'kho-cai-dat-muc-toi-thieu',
        productPath: '/kho/cai-dat',
        steps: [{ side: 'product', role: 'button', name: '^Cấu hình mức tối thiểu' }],
      },
      {
        id: 'kho-canh-bao-dat-hang',
        productPath:
          '/kho/don-dat-hang?from=low_stock&warehouseId=0199f000-0000-7000-8000-00000000c721',
        steps: [],
      },
    ].map((route) => ({
      ...route,
      steps: /** @type {ShotStep[]} */ (route.steps),
      demoHash: null,
      auth: 'tenant',
      fixture: /** @type {const} */ ('settings'),
      note: 'không có trong demo; dữ liệu giả',
    })),
    {
      id: 'kho-ton-muc-toi-thieu',
      productPath: '/kho/ton?warehouseId=0199f000-0000-7000-8000-00000000c721',
      demoHash: '#/inventory',
      auth: 'tenant',
      fixture: 'settings',
      steps: [
        { side: 'product', role: 'button', name: '^Cấu hình mức tối thiểu' },
        { side: 'demo', role: 'button', name: '^Tồn kho' },
      ],
      note: 'dữ liệu giả; mở cấu hình mức tối thiểu từ tồn kho',
    },
    {
      id: 'cai-dat-dat-lich',
      productPath: '/cai-dat/dat-lich',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-dat-lich-ky-nang',
      productPath: '/cai-dat/dat-lich#booking-setup-skills',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-dat-lich-nang-cao',
      productPath: '/cai-dat/dat-lich',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [{ side: 'product', selector: 'summary:has-text("Nâng cao: tin nhắn tự động")' }],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-app-khach-mot-co-so',
      productPath: '/cai-dat/app-khach-hang',
      demoHash: null,
      auth: 'tenant',
      fixture: 'portalSettingsB',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-app-khach-trong',
      productPath: '/cai-dat/app-khach-hang',
      demoHash: null,
      auth: 'tenant',
      fixture: 'portalSettingsEmpty',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'cai-dat-app-khach-loi',
      productPath: '/cai-dat/app-khach-hang',
      demoHash: null,
      auth: 'tenant',
      fixture: 'portalSettingsError',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'settings-branches',
      productPath: '/cai-dat/co-so',
      demoHash: '#/settings',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(2)' }],
      note: 'tab Cơ sở',
    },
    {
      id: 'settings-notifications',
      productPath: '/cai-dat/thong-bao',
      demoHash: '#/settings',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(4)' }],
      note: 'tab Thông báo',
    },
    {
      id: 'settings-appearance',
      productPath: '/cai-dat/giao-dien',
      demoHash: '#/settings',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(5)' }],
      note: 'tab Giao diện',
    },
    {
      id: 'settings-customer-data',
      productPath: '/cai-dat/du-lieu-khach',
      demoHash: '#/settings',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(6)' }],
      note: 'tab Tin mẫu & trường dữ liệu',
    },
    {
      id: 'channel',
      productPath: '/cai-dat/kenh-zalo',
      demoHash: '#/settings',
      auth: 'tenant',
      steps: [{ side: 'demo', selector: '.tabs button:nth-child(3)' }],
      note: '',
    },
    { id: 'audit', productPath: '/cai-dat/nhat-ky', demoHash: '#/audit', auth: 'tenant', note: '' },
    {
      id: 'thong-bao',
      productPath: '/thong-bao',
      demoHash: null,
      auth: 'tenant',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'lich-lam-viec-nghi',
      productPath: '/lich-lam-viec/nghi',
      demoHash: null,
      auth: 'tenant',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'cai-dat-tin-mau',
      productPath: '/cai-dat/tin-mau',
      demoHash: null,
      auth: 'tenant',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'cai-dat-ung-dung',
      productPath: '/cai-dat/ung-dung',
      demoHash: null,
      auth: 'tenant',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'kenh-zalo-huong-dan',
      productPath: '/cai-dat/kenh-zalo/huong-dan',
      demoHash: null,
      auth: 'tenant',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'kho-nha-cung-cap',
      productPath: '/kho/nha-cung-cap',
      demoHash: null,
      auth: 'tenant',
      fixture: 'settings',
      steps: [],
      note: 'không có trong demo; đọc dữ liệu tenant seed',
    },
    {
      id: 'nhan-vien-chi-tiet',
      productPath: `/nhan-vien/${STAFF_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'staffDetail',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'vai-tro-chi-tiet',
      productPath: `/vai-tro/${ROLE_FIXTURE_ID}`,
      demoHash: null,
      auth: 'tenant',
      fixture: 'staffDetail',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'quan-tri-dang-nhap',
      productPath: '/quan-tri/dang-nhap',
      demoHash: null,
      auth: 'none',
      host: 'platform',
      steps: [],
      note: 'không có trong demo',
    },
    {
      id: 'quan-tri',
      productPath: '/quan-tri',
      demoHash: '#/admin',
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'dữ liệu giả; demo gộp tenant và sức khỏe phiên trong một trang',
    },
    {
      id: 'quan-tri-tenant',
      productPath: `/quan-tri/tenant/${PLATFORM_FIXTURE_TENANT_ID}`,
      demoHash: null,
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'quan-tri-tenant-moi',
      productPath: '/quan-tri/tenant/moi',
      demoHash: null,
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'quan-tri-kenh-zalo',
      productPath: '/quan-tri/kenh-zalo',
      demoHash: '#/admin',
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'dữ liệu giả; demo gộp tenant và sức khỏe phiên trong một trang',
    },
    {
      id: 'quan-tri-kenh-zalo-tenant',
      productPath: `/quan-tri/kenh-zalo/${PLATFORM_FIXTURE_TENANT_ID}`,
      demoHash: null,
      auth: 'none',
      host: 'platform',
      fixture: 'platform',
      steps: [],
      note: 'không có trong demo; dữ liệu giả',
    },
    {
      id: 'khach-cong-trang-chu',
      productPath: `/khach/`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §1; dữ liệu giả',
    },
    {
      id: 'khach-trang-chu-mot-co-so',
      productPath: `/khach/`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandB',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §1; dữ liệu giả',
    },
    {
      id: 'khach-co-so',
      productPath: `/khach/co-so`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §2; dữ liệu giả',
    },
    {
      id: 'khach-co-so-chi-tiet',
      productPath: `/khach/co-so/${PORTAL_FIXTURE_BRANCH_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §2; dữ liệu giả',
    },
    {
      id: 'khach-dich-vu',
      productPath: `/khach/dich-vu/${PORTAL_FIXTURE_SERVICE_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §3; dữ liệu giả',
    },
    {
      id: 'khach-dich-vu-khong-co',
      productPath: `/khach/dich-vu/0199f000-0000-7000-8000-00000000ffff`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §3; dữ liệu giả',
    },
    {
      id: 'khach-goi-dich-vu',
      productPath: '/khach/goi-dich-vu',
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; dữ liệu giả',
    },
    {
      id: 'khach-goi-dich-vu-trong',
      productPath: '/khach/goi-dich-vu',
      demoHash: null,
      auth: 'none',
      fixture: 'portalEmpty',
      steps: [],
      note: 'không có trong demo/mẫu; dữ liệu giả',
    },
    {
      id: 'khach-goi-dich-vu-loi',
      productPath: '/khach/goi-dich-vu',
      demoHash: null,
      auth: 'none',
      fixture: 'portalError',
      steps: [],
      note: 'không có trong demo/mẫu; dữ liệu giả',
    },
    {
      id: 'khach-goi-dich-vu-chi-tiet',
      productPath: `/khach/goi-dich-vu/${PORTAL_FIXTURE_PACKAGE_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; dữ liệu giả',
    },
    {
      id: 'khach-goi-dich-vu-khong-co',
      productPath: '/khach/goi-dich-vu/0199f000-0000-7000-8000-00000000ffff',
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; dữ liệu giả',
    },
    {
      id: 'khach-chua-dang-nhap',
      productPath: `/khach/lieu-trinh`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalBrandA',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §4; dữ liệu giả',
    },
    {
      id: 'khach-trong',
      productPath: `/khach/`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalEmpty',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §11; dữ liệu giả',
    },
    {
      id: 'khach-loi',
      productPath: `/khach/`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalError',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §11; dữ liệu giả',
    },
    {
      id: 'khach-chua-mo',
      productPath: `/khach/`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalOff',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §11; dữ liệu giả',
    },
    {
      id: 'khach-chua-mo-trang-con',
      productPath: `/khach/co-so`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalOff',
      steps: [],
      note: 'không có trong demo/mẫu; wireframe §11; dữ liệu giả',
    },
    {
      id: 'khach-dat-lich',
      productPath: `/khach/dat-lich`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeGuest',
      steps: [{ side: 'product', selector: 'input[type="radio"]' }],
      note: 'không có trong demo',
    },
    {
      id: 'khach-dat-lich-dang-nhap',
      productPath: `/khach/dat-lich`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeGuest',
      steps: [
        { side: 'product', selector: 'input[type="radio"]' },
        { side: 'product', selector: 'input[name="khach-slot"]' },
      ],
      note: 'không có trong demo',
    },
    {
      id: 'khach-dat-lich-giu-cho',
      productPath: `/khach/dat-lich`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeBook',
      steps: [
        { side: 'product', selector: 'input[type="radio"]' },
        { side: 'product', selector: 'input[name="khach-slot"]' },
      ],
      note: 'không có trong demo',
    },
    {
      id: 'khach-dat-lich-het-cho',
      productPath: `/khach/dat-lich`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeTaken',
      steps: [
        { side: 'product', selector: 'input[type="radio"]' },
        { side: 'product', selector: 'input[name="khach-slot"]' },
        { side: 'product', role: 'button', name: '^Đặt lịch$' },
      ],
      note: 'không có trong demo',
    },
    {
      id: 'khach-lich-hen-danh-sach',
      productPath: `/khach/lich-hen`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeBook',
      steps: [],
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-lich-hen-trong',
      productPath: `/khach/lich-hen`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeEmpty',
      steps: [],
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-lieu-trinh-danh-sach',
      productPath: '/khach/lieu-trinh',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeTreatments',
      steps: [],
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-lieu-trinh-trong',
      productPath: '/khach/lieu-trinh',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeTreatmentsEmpty',
      steps: [],
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-lieu-trinh-loi',
      productPath: '/khach/lieu-trinh',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeTreatmentsError',
      steps: [],
      waitFor: '.khach-card[role="alert"]',
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-lieu-trinh-chi-tiet',
      productPath: `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeTreatments',
      steps: [],
      note: 'app khách, đối chiếu mockup.html bằng mắt',
    },
    {
      id: 'khach-dong-y',
      productPath: '/khach/dong-y',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeConsent',
      steps: [],
      waitFor: '.khach-card',
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-lieu-trinh-da-khoa',
      productPath: `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeClinicalLocked',
      steps: [],
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-lieu-trinh-da',
      productPath: `/khach/lieu-trinh/${PORTAL_ME_PACKAGE_ID}`,
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeClinical',
      steps: [],
      waitFor: '.khach-photo-grid',
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-tai-khoan-dong-y',
      productPath: '/khach/tai-khoan',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeAccount',
      steps: [],
      waitFor: '.khach-consent-row',
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-trang-chu-dang-nhap',
      productPath: '/khach/',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeHome',
      steps: [],
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-trang-chu-phase2',
      productPath: '/khach/',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeHomePhase2',
      steps: [],
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-don-hang-phase2',
      productPath: '/khach/don-hang',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeHomePhase2',
      steps: [],
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-tai-khoan-phase2',
      productPath: '/khach/tai-khoan',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeAccountPhase2',
      steps: [],
      note: 'app khách, dữ liệu giả',
    },
    {
      id: 'khach-tai-khoan-thong-bao',
      productPath: '/khach/tai-khoan',
      demoHash: null,
      auth: 'none',
      fixture: 'portalMeAccount',
      steps: [],
      note: 'app khách, thẻ thông báo ở trạng thái tắt; không có trong demo; trạng thái chặn/không hỗ trợ/iPhone chưa chụp được',
    },
  ]).map((route) => {
    for (const step of route.steps ?? []) validateShotStep(step);
    return Object.freeze(route);
  }),
);

/** @param {string[]} argv @param {Record<string, string | undefined>} env */
export function parseArgs(argv, env) {
  /** @type {{routes: string[], widths: number[], modes: string[], only: string | undefined, requireAuth: boolean, out: string | undefined, hasCredentials: boolean}} */
  const options = {
    routes: routes.map(({ id }) => id),
    widths: [1280, 390],
    modes: ['light', 'dark'],
    only: undefined,
    requireAuth: false,
    out: undefined,
    hasCredentials: Boolean(env.UI_SHOTS_EMAIL && env.UI_SHOTS_PASSWORD),
  };
  // Unknown route names are useful diagnostics; redact supplied secrets before displaying them.
  /** @param {string} value */
  const safe = (value) => {
    let text = value;
    for (const secret of [env.UI_SHOTS_PASSWORD, env.UI_SHOTS_EMAIL]) {
      if (secret) text = text.split(secret).join('[redacted]');
    }
    return text;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--require-auth') {
      options.requireAuth = true;
      continue;
    }
    if (!flag || !['--routes', '--widths', '--modes', '--only', '--out'].includes(flag)) {
      throw new Error('Unknown option');
    }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    const values = [...new Set(value.split(','))];
    if (flag === '--routes') {
      for (const id of values) {
        if (!routes.some((route) => route.id === id)) {
          throw new Error(`Unknown route: ${safe(id)}`);
        }
      }
      options.routes = values;
    } else if (flag === '--widths') {
      if (
        values.some((width) => !/^\d+$/.test(width) || Number(width) < 1 || Number(width) > 7680)
      ) {
        throw new Error('Invalid widths');
      }
      options.widths = values.map(Number);
    } else if (flag === '--modes') {
      if (values.some((mode) => !['light', 'dark'].includes(mode)))
        throw new Error('Invalid modes');
      options.modes = values;
    } else if (flag === '--only') {
      if (!['product', 'demo'].includes(value)) throw new Error('Invalid side');
      options.only = value;
    } else {
      // Output is a portable relative path beneath the only writable repository mount.
      if (
        !/^\.ui-shots\/[a-zA-Z0-9_/-]+$/.test(value) ||
        value.split('/').includes('..') ||
        safe(value) !== value
      ) {
        throw new Error('Output must be beneath .ui-shots/ and contain no credentials');
      }
      options.out = value;
    }
  }
  return options;
}

/** @param {ReturnType<typeof parseArgs>} options */
export function planShots(options) {
  const shots = [];
  for (const route of routes.filter(({ id }) => options.routes.includes(id))) {
    for (const side of ['product', 'demo']) {
      if ((options.only && options.only !== side) || (side === 'demo' && !route.demoHash)) continue;
      const skipped =
        side === 'product' && route.auth === 'tenant' && !options.hasCredentials
          ? 'missing credentials'
          : undefined;
      if (skipped && options.requireAuth) throw new Error('missing credentials');
      for (const width of options.widths) {
        for (const mode of options.modes) {
          shots.push({
            id: route.id,
            side,
            width,
            mode,
            file: `${route.id}/${side}-${width}-${mode}.png`,
            ...(skipped && { skipped }),
          });
        }
      }
    }
  }
  return shots;
}
