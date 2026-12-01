// The one place that keeps a phone's last frame (last-frame.ts) for the
// dashboard: wrap any eyes and every image they return is recorded.

import { sharedLastFrameStore, type LastFrameStore } from '../last-frame.js';
import type { Eyes } from '../phone.js';

/**
 * `eyes`, with every returned image also kept as the last frame of `udid`.
 * The write runs in the background: it never slows down or fails a capture.
 * `store` null records nothing (default: the shared store).
 */
export function withLastFrame(eyes: Eyes, udid: string, store: LastFrameStore | null = sharedLastFrameStore()): Eyes {
    if (!store) return eyes;
    const record = (image: Buffer): Buffer => {
        try {
            void store.record(udid, image);
        } catch { /* keeping the last frame must never fail a capture */ }
        return image;
    };
    return {
        frame: async () => record(await eyes.frame()),
        lossless: async () => record(await eyes.lossless()),
        close: () => eyes.close(),
    };
}
