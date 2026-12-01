// The MJPEG stream settings of a WDA phone while the brain reads its frames:
// full resolution (frames must have the pixel size of a lossless screenshot,
// see eyes/wda-eyes.ts), a JPEG quality and a frame rate. They are process-wide
// in WDA, so they are put back afterwards: otherwise the dashboard's live view
// would keep streaming full-resolution frames at 30 fps.
//
// openPhone (open-phone.ts) builds one per WDA phone. The hands apply it on the
// app session they open (WdaHands.openApp) and that session puts the old values
// back when it closes.

import type { WdaClient } from './wda-client.js';

/** WDA's MJPEG settings that are changed and put back. */
export const MJPEG_SETTING_KEYS = ['mjpegScalingFactor', 'mjpegServerScreenshotQuality', 'mjpegServerFramerate'] as const;

export const DEFAULT_FRAME_QUALITY = 80;
export const DEFAULT_FRAME_RATE = 30;

export interface WdaStreamSettings {
    /** JPEG quality of stream frames, 30..100. */
    quality: number;
    /** WDA only captures while a client is connected; a high rate just shortens the wait for the next frame. */
    frameRate: number;
}

/** The frame quality from env AGENT_FRAME_QUALITY (a whole number, 30..100), else 80. */
export function frameQualityFromEnv(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.AGENT_FRAME_QUALITY;
    if (raw === undefined || raw === '') return DEFAULT_FRAME_QUALITY;
    const value = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(value) || value < 30 || value > 100) {
        throw new Error(`AGENT_FRAME_QUALITY must be an integer between 30 and 100; received ${raw}`);
    }
    return value;
}

export class WdaStreamTuning {
    /** The values WDA had before the first apply; undefined when nothing has to be put back. */
    private saved: Record<string, unknown> | undefined;
    private readonly wanted: Record<string, unknown>;

    constructor(
        private readonly client: WdaClient,
        settings: Partial<WdaStreamSettings> = {},
        private readonly warn: (message: string) => void = (message) => console.warn(`[wda] ${message}`),
    ) {
        this.wanted = {
            // Full resolution, as /screenshot: caption crops, OCR and pixel checks use the same coordinates.
            mjpegScalingFactor: 100,
            mjpegServerScreenshotQuality: settings.quality ?? DEFAULT_FRAME_QUALITY,
            mjpegServerFramerate: settings.frameRate ?? DEFAULT_FRAME_RATE,
        };
    }

    /** True while there are old values to put back. */
    get pending(): boolean {
        return this.saved !== undefined;
    }

    /**
     * Reads WDA's current values (kept for `restore`), then sets the stream to full resolution, through
     * `sessionId`. When the values cannot be read, they are not put back later (warned). A failed set throws.
     */
    async apply(sessionId: string): Promise<void> {
        if (!this.saved) {
            try {
                const before = await this.client.sessionSettings(sessionId);
                const kept = Object.fromEntries(MJPEG_SETTING_KEYS.filter((key) => before[key] !== undefined).map((key) => [key, before[key]]));
                if (Object.keys(kept).length) this.saved = kept;
            } catch (error) {
                this.warn(`could not read WDA's MJPEG settings; they will stay full-res afterwards: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        await this.client.setSessionSettings(sessionId, this.wanted);
    }

    /**
     * Puts back the values `apply` found, once: through `sessionId`, else through the running session or a
     * short-lived one. Never throws (a failure is warned).
     */
    async restore(sessionId?: string): Promise<void> {
        const saved = this.saved;
        if (!saved) return;
        this.saved = undefined;
        try {
            await this.client.inSession(sessionId, (id) => this.client.setSessionSettings(id, saved));
        } catch (error) {
            this.warn(`could not restore WDA's MJPEG settings: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
