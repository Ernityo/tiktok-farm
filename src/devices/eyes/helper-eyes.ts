// Eyes of a CoreDevice HID phone: a lossless PNG from the HID helper's DVT
// channel. The helper link belongs to the phone (openPhone; it also carries
// the touches), so closing these eyes does not stop it.
//
// Step 3 of docs/hands-eyes-brain-plan.md merges the helpers; until then this
// is where that phone's screenshot channel lives.

import type { Eyes } from '../phone.js';

/** The part of the HID helper link the eyes use (HidLinkHandle has it). */
export interface ScreenshotLink {
    screenshot(): Promise<Buffer>;
}

export class HelperEyes implements Eyes {
    constructor(private readonly link: ScreenshotLink) {}

    /** There is no faster path than the PNG. */
    frame(): Promise<Buffer> {
        return this.link.screenshot();
    }

    lossless(): Promise<Buffer> {
        return this.link.screenshot();
    }

    async close(): Promise<void> {
        // Nothing of its own to stop: the owner of the link closes it.
    }
}
