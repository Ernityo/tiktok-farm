export interface Point { x: number; y: number }
export interface TikTokCoordinates {
    passcodeKeypad: { columnX: [number, number, number]; rowY: [number, number, number, number] };
    tiktok: {
        profileTab: Point; homeTab: Point; accountSwitcher: Point; create: Point; upload: Point;
        selectMultiple: Point; useLayout: Point;
        picker: { circleX: number; columnStep: number; firstY: number; trayY: number; rowStep: number; cellX: number; cellStep: number; cellY: number };
        pickerNext: Point; editorNext: Point; caption: Point; keyboardBack: Point; draft: Point; finish: Point;
        like: Point; save: Point;
        /**
         * The fixed feed swipe. `durationMs` is finger down to lift (humanSwipe). Farm Bench
         * measured 540 ms on the XR at 0.88 pt/ms on the phone (run 2026-11-30T13-21), a finger's
         * median on the feed (0.89, 41 swipes recorded with npm run bench:finger); 610 ms
         * measured 0.72. The ad swipe (shorter, from adStartY) keeps the same speed.
         */
        swipe: { x: number; startY: number; adStartY: number; endY: number; durationMs: number };
    };
}

export const DEVICE_COORDINATES = {
    iphone8: {
        passcodeKeypad: { columnX: [103, 191, 275], rowY: [220, 347, 425, 506] },
        tiktok: {
            profileTab: { x: 338, y: 656 }, homeTab: { x: 38, y: 653 }, accountSwitcher: { x: 185, y: 158 },
            create: { x: 187, y: 640 }, upload: { x: 30, y: 635 }, selectMultiple: { x: 24, y: 618 },
            useLayout: { x: 24, y: 489 },
            picker: { circleX: 106, columnStep: 126, firstY: 482, trayY: 360, rowStep: 125, cellX: 62, cellStep: 125, cellY: 526 },
            pickerNext: { x: 277, y: 617 }, editorNext: { x: 277, y: 637 }, caption: { x: 120, y: 236 },
            keyboardBack: { x: 22, y: 42 }, draft: { x: 98, y: 630 }, finish: { x: 277, y: 630 },
            like: { x: 345, y: 313 }, save: { x: 345, y: 444 }, swipe: { x: 187, startY: 550, adStartY: 420, endY: 150, durationMs: 400 },
        },
    },
    // Measured on the SE3 (see src/devices/coordinates.ts for which values are measured); about 1 pt/ms.
    iphonese3: {
        passcodeKeypad: { columnX: [103, 191, 275], rowY: [220, 347, 425, 506] },
        tiktok: {
            profileTab: { x: 337, y: 643 }, homeTab: { x: 37, y: 643 }, accountSwitcher: { x: 143, y: 89 },
            create: { x: 187, y: 642 }, upload: { x: 30, y: 635 }, selectMultiple: { x: 24, y: 618 },
            useLayout: { x: 24, y: 489 },
            picker: { circleX: 106, columnStep: 126, firstY: 482, trayY: 360, rowStep: 125, cellX: 62, cellStep: 125, cellY: 526 },
            pickerNext: { x: 277, y: 617 }, editorNext: { x: 277, y: 637 }, caption: { x: 120, y: 236 },
            keyboardBack: { x: 22, y: 42 }, draft: { x: 98, y: 630 }, finish: { x: 277, y: 630 },
            like: { x: 344, y: 315 }, save: { x: 344, y: 444 }, swipe: { x: 187, startY: 470, adStartY: 390, endY: 120, durationMs: 350 },
        },
    },
    iphonexr: {
        passcodeKeypad: { columnX: [114, 211, 304], rowY: [295, 466, 571, 680] },
        tiktok: {
            profileTab: { x: 372, y: 840 }, homeTab: { x: 41, y: 840 }, accountSwitcher: { x: 207, y: 182 },
            create: { x: 207, y: 837 }, upload: { x: 33, y: 830 }, selectMultiple: { x: 24, y: 813 },
            useLayout: { x: 24, y: 684 },
            picker: { circleX: 117, columnStep: 138, firstY: 658, trayY: 523, rowStep: 138, cellX: 69, cellStep: 138, cellY: 706 },
            pickerNext: { x: 306, y: 812 }, editorNext: { x: 306, y: 832 }, caption: { x: 120, y: 260 },
            keyboardBack: { x: 22, y: 66 }, draft: { x: 108, y: 825 }, finish: { x: 306, y: 825 },
            like: { x: 383, y: 471 }, save: { x: 383, y: 603 }, swipe: { x: 207, startY: 740, adStartY: 560, endY: 200, durationMs: 540 },
        },
    },
} satisfies Record<string, TikTokCoordinates>;

export type CoordinateProfile = keyof typeof DEVICE_COORDINATES;
export function coordinatesForProfile(profile = 'iphone8'): TikTokCoordinates {
    if (!(profile in DEVICE_COORDINATES)) throw new Error(`Unknown TikTok coordinate profile "${profile}"`);
    return DEVICE_COORDINATES[profile as CoordinateProfile];
}
