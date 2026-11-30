// Flag parsing shared by the BLE hardware tools (ble:calibrate, ble:tap-check).

import type { Point } from '../humanize.js';
import type { BlePointerStyle } from '../registry.js';

export function arg(args: readonly string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}

/** Pointer style from --radius <pt> / --border r,g,b / --border-width <pt> (same flags as ble:cursor-check). */
export function pointerStyleFromArgs(args: readonly string[]): BlePointerStyle | undefined {
    const radius = arg(args, '--radius');
    const borderArg = arg(args, '--border');
    const width = arg(args, '--border-width');
    if (!radius && !borderArg) return undefined;
    if (!radius) throw new Error('--border needs --radius <outer radius pt> too');
    const radiusPt = Number.parseFloat(radius);
    if (!Number.isFinite(radiusPt) || radiusPt <= 0) throw new Error('--radius wants a positive number of points');
    const style: BlePointerStyle = { radiusPt };
    if (borderArg) {
        const rgb = borderArg.split(',').map((v) => Number.parseInt(v, 10));
        if (rgb.length !== 3 || rgb.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) throw new Error('--border wants r,g,b (e.g. 175,34,14)');
        const widthPt = width ? Number.parseFloat(width) : undefined;
        if (widthPt !== undefined && (!Number.isFinite(widthPt) || widthPt <= 0)) throw new Error('--border-width wants a positive number of points');
        style.border = { color: [rgb[0]!, rgb[1]!, rgb[2]!], ...(widthPt !== undefined ? { widthPt } : {}) };
    }
    return style;
}

/** 24 targets, 6 per quadrant, away from the edges (fractions of the screen). */
export function defaultTapTargets(width: number, height: number): Point[] {
    const fx = [0.12, 0.3, 0.42, 0.58, 0.7, 0.88];
    const fy = [0.12, 0.28, 0.4, 0.6, 0.72, 0.88];
    const quadrant = (xs: number[], ys: number[]) => xs.flatMap((x, i) => [{ x, y: ys[i % ys.length]! }, { x, y: ys[(i + 1) % ys.length]! }]);
    const tl = quadrant(fx.slice(0, 3), fy.slice(0, 3));
    const tr = quadrant(fx.slice(3), fy.slice(0, 3));
    const bl = quadrant(fx.slice(0, 3), fy.slice(3));
    const br = quadrant(fx.slice(3), fy.slice(3));
    // Interleave quadrants so consecutive targets cross the screen (long and short moves alike).
    const order: Point[] = [];
    for (let i = 0; i < 6; i += 1) order.push(tl[i]!, br[i]!, tr[i]!, bl[i]!);
    return order.map((p) => ({ x: Math.round(p.x * width * 10) / 10, y: Math.round(p.y * height * 10) / 10 }));
}

export function parseTargets(text: string): Point[] {
    return text.split(';').filter(Boolean).map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`--targets wants "x,y;x,y", got ${JSON.stringify(pair)}`);
        return { x: x!, y: y! };
    });
}
