// Flag parsing shared by the BLE hardware tools (ble:calibrate, ble:tap-check).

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
