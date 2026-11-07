export type Role = 'owner' | 'manager' | 'sale' | 'technician';
export const roleNames: Record<Role, string> = { owner: 'Chủ sở hữu', manager: 'Quản lý cơ sở', sale: 'Lễ tân – Sale', technician: 'Kỹ thuật viên' };
export const branches = ['Quận 1 · TP.HCM', 'Quận 7 · TP.HCM', 'Cầu Giấy · Hà Nội'];
export const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
export function dateOffset(n: number) { const d = new Date(`${today}T12:00:00+07:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }); }
export const money = (n: number) => new Intl.NumberFormat('vi-VN').format(n) + ' ₫';
export const dateLabel = (s: string) => new Date(s.length === 10 ? s + 'T12:00:00+07:00' : s).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' });
export const timeLabel = (s: string) => new Date(s).toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' });
export const uid = () => crypto.randomUUID();
export interface Customer {
    customValues?: Record<string,string>;
    id: string;
    name: string;
    phone: string;
    branch: number;
    assigned: string;
    tag: string;
    source: string;
    spent: number;
    lastVisit: string;
    consent: boolean;
    optOut: boolean;
    note: string;
}
export interface Message {
    id: string;
    text: string;
    direction: 'in' | 'out' | 'note';
    status: string;
    time: string;
    other?: boolean;
    image?: boolean;
}
export interface Conversation {
    id: string;
    customerId: string;
    branch: number;
    assigned: string;
    unread: number;
    closed: boolean;
    messages: Message[];
}
export const appointmentStatuses = ['Chờ duyệt', 'Đề xuất giờ khác', 'Đã xác nhận', 'Từ chối', 'Đã check-in', 'Đang làm', 'Hoàn thành', 'Đã hủy', 'Vắng mặt'];
export const transitions: Record<string, string[]> = { 'Chờ duyệt': ['Đã xác nhận', 'Đề xuất giờ khác', 'Từ chối', 'Đã hủy'], 'Đề xuất giờ khác': ['Đã xác nhận', 'Từ chối', 'Đã hủy'], 'Đã xác nhận': ['Đã check-in', 'Đã hủy', 'Vắng mặt'], 'Đã check-in': ['Đang làm', 'Đã hủy'], 'Đang làm': ['Hoàn thành', 'Đã hủy'] };
export interface Appointment {
    id: string;
    customerId: string;
    branch: number;
    serviceId: string;
    staffId: string;
    date: string;
    time: string;
    status: string;
    history: string[];
}
export interface Staff {
    id: string;
    name: string;
    role: string;
    branch: number;
    active: boolean;
}
export interface Product {
    id: string;
    name: string;
    sku: string;
    category: string;
    unit: string;
    price: number;
    cost: number;
    min: number;
    active: boolean;
}
export interface Movement {
    id: string;
    productId: string;
    branch: number;
    quantity: number;
    type: string;
    time: string;
    lot: string;
    expiry: string;
}
export interface Service {
    id: string;
    name: string;
    price: number;
    duration: number;
    cleanup: number;
}
export interface Supplier {
    id: string;
    name: string;
    contact: string;
    address: string;
    note: string;
}
export interface Campaign {
    branch: number;
    id: string;
    name: string;
    type: string;
    status: string;
    sent: number;
    read: number;
    replies: number;
    booked: number;
    errors: number;
    text: string;
}
export interface Audit {
    id: string;
    action: string;
    actor: string;
    branch: number;
    time: string;
}
export interface Sale {
    id: string;
    customerId: string;
    productId: string;
    quantity: number;
    amount: number;
    time: string;
    branch: number;
}
export interface CustomRole {
    id: string;
    name: string;
    permissions: Record<string, string>;
}
export interface PlatformTenant {
    id: string;
    name: string;
    branches: number;
    users: number;
    plan: string;
    active: boolean;
}
export interface State {
    version: 1;
    platformTenants: PlatformTenant[];
    services: Service[];
    categories: string[];
    suppliers: Supplier[];
    recipes: Record<string, {
        productId: string;
        quantity: number;
    }[]>;
    loggedIn: boolean;
    role: Role;
    branch: number;
    customers: Customer[];
    conversations: Conversation[];
    appointments: Appointment[];
    staff: Staff[];
    products: Product[];
    movements: Movement[];
    campaigns: Campaign[];
    audit: Audit[];
    sales: Sale[];
    shifts: Record<string, string>;
    customRoles: CustomRole[];
    settings: {
        privacy: boolean;
        push: boolean;
        spaName: string;
        email: string;
        branchDetails: {
            hours: string;
            rooms: number;
            address: string;
        }[];
        quickReplies: string[];
        fields: string[];
        connected: boolean[];
    };
}
export const services: Service[] = ['Chăm sóc da chuyên sâu', 'Điều trị mụn sinh học', 'Triệt lông công nghệ cao', 'Gội đầu dưỡng sinh', 'Massage body thư giãn', 'Peel da sinh học', 'Laser trẻ hóa'].map((name, i) => ({ id: 'sv' + i, name, price: [650000, 890000, 1200000, 250000, 550000, 1250000, 2200000][i], duration: [60, 75, 45, 45, 90, 60, 45][i], cleanup: 15 }));
const names = ['Nguyễn Ngọc Anh', 'Trần Thảo Vy', 'Lê Minh Châu', 'Phạm Hoàng Yến', 'Võ Thanh Trúc', 'Đặng Bảo Ngọc', 'Bùi Khánh Linh', 'Đỗ Phương Thảo', 'Huỳnh Mai Chi', 'Ngô Hà My', 'Dương Tú Anh', 'Vũ Thu Hà', 'Nguyễn Lan Hương', 'Trần Mỹ Duyên', 'Lê Hoài An', 'Phan Như Quỳnh', 'Hoàng Bích Ngân', 'Võ Diệu Linh', 'Đỗ Ngọc Trâm', 'Bùi Quỳnh Anh'];
export const tags = ['VIP', 'Mới', 'Liệu trình trị mụn', 'Sắp hết liệu trình', 'Chăm sóc định kỳ'];
export function createSeed(): State {
    const staff: Staff[] = ['Nguyễn Hà Linh', 'Trần Minh Trang', 'Lê Thu Ngân', 'Phạm Hoài Thương', 'Võ Bảo Châu', 'Đỗ Thanh Tâm', 'Nguyễn Kim Anh', 'Bùi Thảo Nhi', 'Trần Ngọc Hân', 'Lê Minh Phương', 'Phạm Quỳnh Mai', 'BS. Nguyễn Ánh Dương'].map((name, i) => ({ id: 's' + i, name, role: i === 0 ? 'Chủ sở hữu' : i === 1 ? 'Quản lý cơ sở' : i === 2 ? 'Lễ tân – Sale' : i === 11 ? 'Bác sỹ da liễu' : 'Kỹ thuật viên', branch: i < 4 ? 0 : i % 3, active: true }));
    const customers: Customer[] = Array.from({ length: 60 }, (_, i) => ({ id: 'c' + i, name: names[i % 20] + (i >= 20 ? ' ' + ['', '(chị)', '(cô)'][Math.floor(i / 20)] : ''), phone: (i % 2 ? '093' : '038') + String(5621000 + i).padStart(7, '0'), branch: i % 3, assigned: i % 4 === 0 ? 's3' : 's2', tag: tags[i % 5], source: ['Zalo', 'Facebook', 'Vãng lai', 'Giới thiệu'][i % 4], spent: (i % 11) * 1250000, lastVisit: dateOffset(-(i % 38)), consent: i % 7 !== 0, optOut: i % 13 === 0, note: 'Ưu tiên lịch buổi chiều. Thích không gian yên tĩnh.' }));
    customers[0].consent = true;
    customers[1].phone = customers[0].phone;
    const conversations: Conversation[] = customers.slice(0, 25).map((c, i) => ({ id: 'chat' + i, customerId: c.id, branch: c.branch, assigned: i % 6 === 0 ? '' : c.assigned, unread: i < 7 ? i % 3 + 1 : 0, closed: i % 5 === 4, messages: [{ id: 'm' + i + 'a', text: 'Chào Lavender, chị muốn tư vấn liệu trình chăm sóc da ạ.', direction: 'in', status: 'Đã xem', time: new Date(Date.now() - 3600000).toISOString() }, { id: 'm' + i + 'b', text: 'Dạ em chào chị ' + c.name.split(' ').at(-1) + ' 🌷 Lavender rất vui được chăm sóc chị. Chị muốn đặt lịch ở cơ sở nào ạ?', direction: 'out', status: 'Đã xem', time: new Date(Date.now() - 3000000).toISOString(), other: i % 3 === 0 }, { id: 'm' + i + 'c', text: ['Chiều mai khoảng 15 giờ còn lịch không em?', 'Liệu trình trị mụn bao nhiêu một buổi vậy em?', 'Chị gửi ảnh da để bác sỹ tư vấn nhé.', 'Sau buổi peel da hôm qua chị hơi đỏ, có sao không em?'][i % 4], direction: 'in', status: 'Đã xem', time: new Date(Date.now() - i * 180000).toISOString(), image: i % 4 === 2 }] }));
    const products: Product[] = ['Serum phục hồi B5', 'Kem chống nắng SPF50+', 'Mặt nạ cấp ẩm HA', 'Tinh dầu lavender', 'Găng tay y tế', 'Serum peel sinh học', 'Sữa rửa mặt dịu nhẹ', 'Bông tẩy trang hữu cơ'].map((name, i) => ({ id: 'p' + i, name, sku: 'LAV-' + String(i + 1).padStart(3, '0'), category: i === 4 || i === 7 ? 'Vật tư tiêu hao' : 'Chăm sóc da', unit: ['chai', 'tuýp', 'miếng', 'chai', 'hộp', 'ml', 'chai', 'gói'][i], price: [650000, 420000, 85000, 320000, 120000, 25000, 280000, 65000][i], cost: [320000, 210000, 30000, 150000, 80000, 12000, 120000, 30000][i], min: 10, active: true }));
    return { version: 1, platformTenants: [{ id: 't1', name: 'Lavender Spa & Clinic', branches: 3, users: 12, plan: 'Chuyên nghiệp', active: true }, { id: 't2', name: 'An Nhiên Beauty', branches: 2, users: 8, plan: 'Cơ bản', active: true }, { id: 't3', name: 'Mộc Wellness', branches: 1, users: 5, plan: 'Cơ bản', active: false }, { id: 't4', name: 'Élan Skin Clinic', branches: 5, users: 26, plan: 'Doanh nghiệp', active: true }], services: services.map(s => ({ ...s })), categories: ['Chăm sóc da', 'Vật tư tiêu hao'], suppliers: ['Công ty Dược mỹ phẩm An Nhiên', 'Lavender Organic Việt Nam', 'Vật tư y tế Minh Tâm'].map((name, i) => ({ id: 'supplier' + i, name, contact: '028 3822 ' + (1000 + i), address: 'TP. Hồ Chí Minh', note: ['Mỹ phẩm & serum chính hãng', 'Tinh dầu và sản phẩm hữu cơ', 'Vật tư tiêu hao y tế'][i] })), recipes: { sv5: [{ productId: 'p5', quantity: 5 }, { productId: 'p4', quantity: 1 }] }, loggedIn: false, role: 'owner', branch: -1, customers, conversations, staff, products, appointments: Array.from({ length: 56 }, (_, i) => ({ id: 'a' + i, customerId: 'c' + i, branch: i % 3, serviceId: 'sv' + i % 7, staffId: 's' + (3 + i % 3 + (Math.floor(i / 3) % 2) * 3), date: dateOffset(Math.floor(i / 4) - 3), time: ['09:00', '10:30', '14:00', '15:30'][i % 4], status: i < 12 ? 'Hoàn thành' : i < 17 ? 'Chờ duyệt' : 'Đã xác nhận', history: ['Đã tạo lịch · ' + dateLabel(today)] })), movements: products.flatMap((p, i) => branches.map((_, branch) => ({ id: 'stock' + i + branch, productId: p.id, branch, quantity: i % 3 === 0 ? 6 : 30 + i * 3, type: 'Nhập đầu kỳ', time: new Date().toISOString(), lot: 'LO-2610-' + i, expiry: '2027-10-30' }))), campaigns: [{ id: 'cp0', branch: 0, name: 'Một chút yêu thương sau liệu trình', type: 'Theo sự kiện', status: 'Đang chạy', sent: 248, read: 212, replies: 46, booked: 28, errors: 2, text: 'Chào {ten_khach}, làn da chị hôm nay thế nào? Lavender luôn ở đây để hỗ trợ chị 🌷' }, { id: 'cp1', branch: 1, name: 'Tháng 11 · Rạng rỡ đón mùa mới', type: 'Broadcast', status: 'Đã lên lịch', sent: 0, read: 0, replies: 0, booked: 0, errors: 0, text: 'Ưu đãi chăm sóc da dành riêng cho chị {ten_khach}.' }, { id: 'cp2', branch: 0, name: 'Chào mừng khách hàng mới', type: 'Drip', status: 'Đang chạy', sent: 182, read: 156, replies: 31, booked: 19, errors: 1, text: 'Chào mừng {ten_khach} đến với Lavender!' }, { id: 'cp3', branch: 2, name: 'Đã lâu mình chưa gặp', type: 'Tái kích hoạt', status: 'Tự tạm dừng', sent: 85, read: 62, replies: 12, booked: 7, errors: 12, text: 'Lavender nhớ chị {ten_khach}.' }], audit: ['Đăng nhập hệ thống', 'Kết nối Zalo cơ sở Quận 1', 'Cập nhật cấu hình campaign', 'Nhập kho đầu kỳ', 'Cập nhật quyền nhân viên'].map((action, i) => ({ id: 'log' + i, action, actor: 'Nguyễn Hà Linh', branch: i % 3, time: new Date(Date.now() - i * 3600000).toISOString() })), sales: [], shifts: {}, customRoles: [], settings: { privacy: true, push: true, spaName: 'Lavender Spa & Clinic', email: 'hello@lavender.example', branchDetails: branches.map((_, i) => ({ hours: '08:00 – 20:00', rooms: 3, address: ['24 Nguyễn Thị Minh Khai, Bến Nghé', '128 Nguyễn Đức Cảnh, Tân Phong', '86 Trần Thái Tông, Dịch Vọng'][i] })), quickReplies: ['Dạ em chào chị 🌷 Lavender có thể hỗ trợ gì cho chị ạ?', 'Em đã ghi nhận thông tin. Chị chờ em kiểm tra lịch một chút nhé.', 'Sau liệu trình, chị nhớ dưỡng ẩm và chống nắng đầy đủ nhé.'], fields: ['Nghề nghiệp', 'Ngày sinh', 'Sở thích chăm sóc'], connected: [true, true, false] } };
}
