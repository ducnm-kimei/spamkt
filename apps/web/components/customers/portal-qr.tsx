import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

const QUIET_ZONE = 4;

function buildMatrix(value: string): { d: string; size: number } | null {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) d += `M${col} ${row}h1v1h-1z`;
      }
    }
    return { d, size: count + QUIET_ZONE * 2 };
  } catch {
    return null;
  }
}

export function PortalQr({ value, label }: Readonly<{ value: string; label: string }>) {
  const matrix = useMemo(() => buildMatrix(value), [value]);
  if (matrix === null) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`-${QUIET_ZONE} -${QUIET_ZONE} ${matrix.size} ${matrix.size}`}
      shapeRendering="crispEdges"
      className="size-40 shrink-0 rounded-control bg-surface-raised p-2 fill-ink"
    >
      <path d={matrix.d} />
    </svg>
  );
}
