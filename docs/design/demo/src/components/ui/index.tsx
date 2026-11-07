import { useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from 'react';
import { X, Flower2, Search } from 'lucide-react';
export function Button({ children, className = '', variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
}) { return <button className={`btn ${variant} ${className}`} {...props}>{children}</button>; }
export function Card({ children, className = '' }: {
    children: ReactNode;
    className?: string;
}) { return <section className={'card ' + className}>{children}</section>; }
export function Badge({ children, tone = '' }: {
    children: ReactNode;
    tone?: string;
}) { return <span className={'badge ' + (tone || (/Hoàn|xác nhận|chạy|kết nối|hoạt động|xem/.test(String(children)) ? 'green' : /chờ|Chờ|lại|dừng/.test(String(children)) ? 'amber' : ''))}>{children}</span>; }
export function Avatar({ name, small = false }: {
    name: string;
    small?: boolean;
}) { return <span className={'avatar ' + (small ? 'small' : '')} style={{ '--avatar-hue': String((name.charCodeAt(0) * 17 + name.length * 31) % 360) } as React.CSSProperties}>{name.split(' ').filter(Boolean).slice(-2).map(s => s[0]).join('')}</span>; }
export function Empty({ text = 'Không có kết quả phù hợp. Hãy thử thay đổi bộ lọc.' }: {
    text?: string;
}) { return <div className="empty"><Flower2 size={36}/><h3>Một khoảng lặng nhỏ</h3><p>{text}</p></div>; }
export function SearchBox({ value, onChange, placeholder = 'Tìm kiếm…' }: {
    value: string;
    onChange: (s: string) => void;
    placeholder?: string;
}) { return <div className="search"><Search size={17}/><input aria-label={placeholder} placeholder={placeholder} value={value} onChange={e => onChange(e.target.value)}/></div>; }
export function Tabs({ items, value, onChange }: {
    items: string[];
    value: string;
    onChange: (s: string) => void;
}) { return <div className="tabs">{items.map(x => <button key={x} className={x === value ? 'active' : ''} onClick={() => onChange(x)}>{x}</button>)}</div>; }
export function Modal({ title, children, onClose }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
}) { const ref = useRef<HTMLDivElement>(null); useEffect(() => { const previous = document.activeElement as HTMLElement; const el = ref.current; el?.querySelector<HTMLElement>('button,input,select,textarea')?.focus(); const handler = (e: KeyboardEvent) => { if (e.key === 'Escape')
    onClose(); if (e.key === 'Tab' && el) {
    const items = Array.from(el.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, textarea, a[href]'));
    const first = items[0], last = items.at(-1);
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
    }
    else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
    }
} }; document.addEventListener('keydown', handler); const old = document.body.style.overflow; document.body.style.overflow = 'hidden'; return () => { document.removeEventListener('keydown', handler); document.body.style.overflow = old; previous?.focus(); }; }, [onClose]); return <div className="overlay" onMouseDown={e => { if (e.target === e.currentTarget)
    onClose(); }}><div ref={ref} role="dialog" aria-modal="true" aria-label={title} className="modal"><header><h2>{title}</h2><Button variant="ghost" aria-label="Đóng" onClick={onClose}><X size={20}/></Button></header>{children}</div></div>; }
export function Field({ label, children }: {
    label: string;
    children: ReactNode;
}) { return <label className="field"><span>{label}</span>{children}</label>; }
