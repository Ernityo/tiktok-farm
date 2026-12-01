import sharp from 'sharp';

// The Follow "+" on TikTok's right rail: a red disc (TikTok red, like a
// liked heart) with a white +, overlapping the bottom of the creator's
// avatar, centred ~50 pt above the heart in the same column (measured on
// iPhone XR screenshots, normal and shifted-down rails). It's gone once you
// follow the creator, so finding no disc means "already following".

/** Search window around the expected spot, in points, relative to the heart centre. */
const WINDOW = { halfWidth: 20, top: -72, bottom: -30 } as const;
/** The disc is ~22 pt across. */
const DISC_PT = 22;

function isTikTokRed(r: number, g: number, b: number): boolean {
    return r > 200 && g < 100 && b > 40 && b < 150;
}

/**
 * Where the Follow + is (points), given the heart's centre from
 * detectEngagementControls, or undefined when there is no + (already
 * following, or not a normal video).
 */
export async function detectFollowPlus(screenshot: Buffer, scale: number, heart: { x: number; y: number }): Promise<{ x: number; y: number } | undefined> {
    const { data, info } = await sharp(screenshot).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const x0 = Math.max(0, Math.round((heart.x - WINDOW.halfWidth) * scale));
    const x1 = Math.min(info.width - 1, Math.round((heart.x + WINDOW.halfWidth) * scale));
    const y0 = Math.max(0, Math.round((heart.y + WINDOW.top) * scale));
    const y1 = Math.min(info.height - 1, Math.round((heart.y + WINDOW.bottom) * scale));
    const diameter = DISC_PT * scale;
    const width = x1 - x0 + 1;
    const height = y1 - y0 + 1;
    const red = new Uint8Array(width * height);
    for (let y = y0; y <= y1; y++) {
        const row = (y - y0) * width;
        let count = 0;
        for (let x = x0; x <= x1; x++) {
            const i = (y * info.width + x) * info.channels;
            if (isTikTokRed(data[i]!, data[i + 1]!, data[i + 2]!)) {
                red[row + x - x0] = 1;
                count += 1;
            }
        }
        // Only rows with a real slice of the disc: this drops stray red video pixels, and
        // thin red strokes of an avatar that touch the top of the disc (full-ad-tiktok-sticker).
        if (count < diameter * 0.15) red.fill(0, row, row + width);
    }

    // Then each patch of touching red pixels on its own: red in the video (a red face)
    // right below or beside the disc is a separate patch and doesn't stretch it
    // (tiktok-se3-feed-ai-popcorn). The white + doesn't split the disc: its ring of red
    // goes round it.
    const discArea = Math.PI * (diameter / 2) ** 2;
    let found: { pixels: number; centreX: number; centreY: number } | undefined;
    const seen = new Uint8Array(width * height);
    const stack: number[] = [];
    for (let start = 0; start < red.length; start++) {
        if (!red[start] || seen[start]) continue;
        let pixels = 0;
        let sumX = 0;
        let sumY = 0;
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        seen[start] = 1;
        stack.push(start);
        while (stack.length) {
            const index = stack.pop()!;
            const px = index % width;
            const py = (index - px) / width;
            pixels += 1;
            sumX += px;
            sumY += py;
            minX = Math.min(minX, px);
            maxX = Math.max(maxX, px);
            minY = Math.min(minY, py);
            maxY = Math.max(maxY, py);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = px + dx;
                    const ny = py + dy;
                    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                    const next = ny * width + nx;
                    if (red[next] && !seen[next]) {
                        seen[next] = 1;
                        stack.push(next);
                    }
                }
            }
        }
        const patchWidth = maxX - minX + 1;
        const patchHeight = maxY - minY + 1;
        // Disc-shaped: about as tall as wide, near the expected size, mostly red (the + is white).
        if (patchHeight < diameter * 0.65 || patchHeight > diameter * 1.4 || patchWidth < diameter * 0.65 || patchWidth > diameter * 1.4) continue;
        if (pixels < discArea * 0.45) continue;
        if (!found || pixels > found.pixels) found = { pixels, centreX: x0 + sumX / pixels, centreY: y0 + sumY / pixels };
    }
    if (!found) return undefined;
    const { centreX, centreY } = found;
    // Same column as the heart.
    if (Math.abs(centreX / scale - heart.x) > 6) return undefined;
    return { x: Math.round(centreX / scale), y: Math.round(centreY / scale) };
}
