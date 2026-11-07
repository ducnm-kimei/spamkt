import type { State, Role, Appointment } from '../data/seed';
export function hasScope(role: Role, branch: number, assigned: string, filterBranch = -1) { return (filterBranch === -1 || branch === filterBranch) && (role === 'owner' || role === 'manager' && branch === 0 || role === 'sale' && assigned === 's2' || role === 'technician' && assigned === 's3'); }
export function stockBalance(state: State, productId: string, branch: number) { return state.movements.filter(m => m.productId === productId && m.branch === branch).reduce((n, m) => n + m.quantity, 0); }
export const minutes = (time: string) => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
export function isAvailable(state: State, staffId: string, branch: number, date: string, time: string, serviceId: string, excludeId?: string) { const staff = state.staff.find(s => s.id === staffId); if (!staff || !staff.active || staff.branch !== branch)
    return false; const service = state.services.find(s => s.id === serviceId); if (!service)
    return false; const start = minutes(time); const end = start + service.duration + service.cleanup; const shift = state.shifts[staffId + '|' + date] || 'Sáng + Chiều'; const ranges: Record<string, number[][]> = { 'Sáng': [[480, 720]], 'Chiều': [[780, 1020]], 'Tối': [[1020, 1200]], 'Sáng + Chiều': [[480, 720], [780, 1020]], 'Nghỉ': [] }; if (!(ranges[shift] || []).some(([a, b]) => start >= a && end <= b))
    return false; return !state.appointments.some(a => { if (a.id === excludeId || a.staffId !== staffId || a.date !== date || ['Đã hủy', 'Từ chối', 'Vắng mặt'].includes(a.status))
    return false; const s = state.services.find(s => s.id === a.serviceId); return start < minutes(a.time) + (s?.duration || 60) + (s?.cleanup || 15) && end > minutes(a.time); }); }
export function canTransition(role: Role, appointment: Appointment, status: string) { if (role === 'owner' || role === 'manager' && appointment.branch === 0)
    return true; if (role === 'sale')
    return status === 'Đã hủy'; return appointment.staffId === 's3' && ['Đang làm', 'Hoàn thành'].includes(status); }
