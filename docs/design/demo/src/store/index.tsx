import { hasScope } from './domain';
import { createContext, useContext, useEffect, useReducer, useState, type ReactNode } from 'react';
import { createSeed, uid, roleNames, type State, type Audit, type Role, type Customer } from '../data/seed';
type Action = {
    type: 'update';
    run: (s: State) => State;
} | {
    type: 'reset';
};
function reducer(s: State, a: Action): State { return a.type === 'reset' ? createSeed() : a.run(s); }
function load(): State { try {
    const v = JSON.parse(localStorage.getItem('spamkt-demo-v1') || 'null');
    if (v?.version === 1 && Array.isArray(v.customers) && Array.isArray(v.movements) && Array.isArray(v.conversations) && Array.isArray(v.appointments) && Array.isArray(v.products) && Array.isArray(v.audit) && ['owner','manager','sale','technician'].includes(v.role))
        return { ...createSeed(), ...v, settings: { ...createSeed().settings, ...v.settings } };
}
catch { } return createSeed(); }
interface Context {
    state: State;
    update: (run: (s: State) => State) => void;
    reset: () => void;
    notify: (s: string) => void;
    toast: string;
    audit: (action: string) => void;
    canManage: boolean;
    canSee: (c: Pick<Customer, 'branch' | 'assigned'>) => boolean;
    phone: (c: Customer) => string;
    setRole: (r: Role) => void;
}
const Store = createContext<Context | null>(null);
export function Provider({ children }: {
    children: ReactNode;
}) { const [state, dispatch] = useReducer(reducer, undefined, load); const [toast, setToast] = useState('');useEffect(()=>{const sync=(e:StorageEvent)=>{if(e.key==='spamkt-demo-v1'&&e.newValue)dispatch({type:'update',run:()=>load()});};window.addEventListener('storage',sync);return()=>window.removeEventListener('storage',sync)},[]); useEffect(() => { try {
    localStorage.setItem('spamkt-demo-v1', JSON.stringify(state));
}
catch {
    setToast('Không thể lưu trên thiết bị này. Thao tác vẫn giữ trong phiên hiện tại.');
} }, [state]); useEffect(() => { if (!toast)
    return; const t = setTimeout(() => setToast(''), 5000); return () => clearTimeout(t); }, [toast]); useEffect(() => { const t = setInterval(() => dispatch({ type: 'update', run: s => { let changed = false; const processed = new Set<number>(); const messages = new Map<string, string>(); for (const c of s.conversations) {
        for (const m of c.messages) {
            if (m.status === 'Đã gửi') {
                messages.set(m.id, 'Đã xem');
                changed = true;
            }
            if (m.status === 'Đang chờ hàng đợi' && !processed.has(c.branch)) {
                processed.add(c.branch);
                messages.set(m.id, s.settings.connected[c.branch] ? 'Đã gửi' : 'Lỗi · phiên Zalo mất kết nối');
                changed = true;
            }
        }
    } return changed ? { ...s, conversations: s.conversations.map(c => ({ ...c, messages: c.messages.map(m => messages.has(m.id) ? { ...m, status: messages.get(m.id)! } : m) })) } : s; } }), 1000); return () => clearInterval(t); }, []); const update = (run: (s: State) => State) => dispatch({ type: 'update', run }); const audit = (action: string) => update(s => ({ ...s, audit: [{ id: uid(), action, actor: roleNames[s.role], branch: s.branch < 0 ? 0 : s.branch, time: new Date().toISOString() } satisfies Audit, ...s.audit] })); const canSee = (c: Pick<Customer, 'branch' | 'assigned'>) => hasScope(state.role, c.branch, c.assigned, state.branch); return <Store.Provider value={{ state, update, reset: () => dispatch({ type: 'reset' }), notify: setToast, toast, audit, canManage: state.role === 'owner' || state.role === 'manager', canSee, phone: c => state.role === 'owner' || state.role === 'manager' ? c.phone : c.phone.slice(0, 2) + 'xx xxx ' + c.phone.slice(-3), setRole: role => update(s => ({ ...s, role, branch: role === 'owner' ? -1 : 0 })) }}>{children}</Store.Provider>; }
export function useStore() { const c = useContext(Store); if (!c)
    throw new Error('Missing provider'); return c; }
