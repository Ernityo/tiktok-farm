export interface Point {
    x: number;
    y: number;
}

export interface DeviceCoordinates {
    displayName: string;
    productTypes: readonly string[];
    screenSize: {
        width: number;
        height: number;
    };
    passcodeKeypad: {
        columnX: [number, number, number];
        rowY: [number, number, number, number];
    };
    tiktok: {
        profileTab: Point;
        homeTab: Point;
        accountSwitcher: Point;
        create: Point;
        upload: Point;
        selectMultiple: Point;
        useLayout: Point;
        picker: {
            circleX: number;
            columnStep: number;
            firstY: number;
            trayY: number;
            rowStep: number;
            cellX: number;
            cellStep: number;
            cellY: number;
        };
        pickerNext: Point;
        editorNext: Point;
        caption: Point;
        keyboardBack: Point;
        draft: Point;
        finish: Point;
        like: Point;
        save: Point;
        /** A creator profile's "<" (top left). The feed's LIVE button is in the same spot: only tap it on a profile. */
        profileBack: Point;
        /** The "<" of the player opened from a profile's video grid (same caution as profileBack). */
        playerBack: Point;
        /** The magnifier at the top right of For You: opens search (src/tiktok/search.ts). */
        search: Point;
        swipe: {
            x: number;
            startY: number;
            /**
             * Start height used on ads instead of startY. Ads put sign-up
             * forms and CTA buttons ("Regarder", "Envoyer", "Réserver") around
             * startY; starting higher keeps the swipe on the video itself.
             */
            adStartY: number;
            endY: number;
            durationMs: number;
        };
    };
    /**
     * Facebook app layout. Optional: only profiles measured on a real device
     * have it, and the Facebook tasks refuse to run without it. J'aime itself
     * is located on screen per Reel (see src/facebook/reels-controls.ts).
     */
    facebook?: {
        /** Reels icon in the floating bottom tab bar (second from the left). */
        reelsTab: Point;
        /** Upward swipe to the next Reel; starts above the caption and pop-ups. */
        swipe: { x: number; startY: number; endY: number; durationMs: number };
    };
}

export const DEFAULT_COORDINATE_PROFILE = 'iphone8';

// Add another named layout here, then set that key as coordinateProfile on
// the matching devices.json entry. Devices without a key use iphone8.
export const DEVICE_COORDINATES = {
    iphone8: {
        displayName: 'iPhone 8',
        productTypes: ['iPhone10,1', 'iPhone10,4'],
        screenSize: { width: 375, height: 667 },
        passcodeKeypad: {
            columnX: [103, 191, 275],
            rowY: [220, 347, 425, 506],
        },
        tiktok: {
            profileTab: { x: 338, y: 656 },
            homeTab: { x: 38, y: 653 },
            accountSwitcher: { x: 185, y: 158 },
            create: { x: 187, y: 640 },
            upload: { x: 30, y: 635 },
            selectMultiple: { x: 24, y: 618 },
            useLayout: { x: 24, y: 489 },
            picker: {
                circleX: 106,
                columnStep: 126,
                firstY: 482,
                trayY: 360,
                rowStep: 125,
                cellX: 62,
                cellStep: 125,
                cellY: 526,
            },
            pickerNext: { x: 277, y: 617 },
            editorNext: { x: 277, y: 637 },
            caption: { x: 120, y: 236 },
            keyboardBack: { x: 22, y: 42 },
            draft: { x: 98, y: 630 },
            finish: { x: 277, y: 630 },
            like: { x: 345, y: 313 },
            save: { x: 345, y: 444 },
            // Not measured on an iPhone 8: the SE (2nd/3rd gen) values, same 375×667 layout and 20 pt status bar.
            profileBack: { x: 29, y: 42 },
            playerBack: { x: 22, y: 42 },
            search: { x: 347, y: 42 },
            swipe: { x: 187, startY: 550, adStartY: 420, endY: 150, durationMs: 450 },
        },
    },
    // 375×667 pt, 2 px a point, home button (no notch, no home indicator): the
    // iPhone SE 2nd/3rd gen. Measured on the SE3 (iOS 27.2.1, TikTok 47.7 in
    // English, 2026-11-30) from screenshots of the For You feed, two ads, a
    // comment sheet, a creator profile and the own Profile tab:
    //   profileTab, homeTab, create (icon centres in the tab bar, 618–667 pt;
    //   profileTab and homeTab were tapped and worked), like / save (rail with
    //   the caption at its normal height; the rail moves up 36 pt when a
    //   search strip shows and down ~14 pt on some ads — the farm finds it on
    //   screen), accountSwitcher (the arrow after the name on the own Profile
    //   tab, for a short name like "katy.col"; ensureTikTokAccount finds it on
    //   screen), profileBack (tapped and worked), swipe (5 feed swipes from
    //   ~470 and 2 ad swipes from ~390 all paged; the ads' CTA buttons sit at
    //   550–590 pt and their names at 420–480 pt, so the ad swipe starts above).
    // Not measured (it would take creating/posting, which wasn't allowed):
    // upload, selectMultiple, useLayout, picker, pickerNext, editorNext,
    // caption, keyboardBack, draft, finish: copied from iphone8 (same screen
    // size), unverified. playerBack: the XR's offset under the status bar
    // applied to the SE's 20 pt one, unverified. passcodeKeypad: key centres
    // measured on the SE3's lock screen (iOS 27.2.1, 2026-12-01; the fixture
    // test/fixtures/lock-screen/se3-keypad.jpg).
    iphonese3: {
        displayName: 'iPhone SE (2nd/3rd gen)',
        productTypes: ['iPhone14,6', 'iPhone12,8'],
        screenSize: { width: 375, height: 667 },
        passcodeKeypad: {
            columnX: [84, 188, 291],
            rowY: [244, 332, 420, 508],
        },
        tiktok: {
            profileTab: { x: 337, y: 643 },
            homeTab: { x: 37, y: 643 },
            accountSwitcher: { x: 143, y: 89 },
            create: { x: 187, y: 642 },
            upload: { x: 30, y: 635 },
            selectMultiple: { x: 24, y: 618 },
            useLayout: { x: 24, y: 489 },
            picker: {
                circleX: 106,
                columnStep: 126,
                firstY: 482,
                trayY: 360,
                rowStep: 125,
                cellX: 62,
                cellStep: 125,
                cellY: 526,
            },
            pickerNext: { x: 277, y: 617 },
            editorNext: { x: 277, y: 637 },
            caption: { x: 120, y: 236 },
            keyboardBack: { x: 22, y: 42 },
            draft: { x: 98, y: 630 },
            finish: { x: 277, y: 630 },
            like: { x: 344, y: 315 },
            save: { x: 344, y: 444 },
            profileBack: { x: 29, y: 42 },
            playerBack: { x: 22, y: 42 },
            search: { x: 347, y: 42 },
            swipe: { x: 187, startY: 470, adStartY: 390, endY: 120, durationMs: 350 },
        },
    },
    // 414×896 pt (also iPhone 11). Feed targets (tabs, create, like, save,
    // swipe) were measured on a real XR; the rest are scaled from iphone8 and
    // should be verified / calibrated from the dashboard.
    iphonexr: {
        displayName: 'iPhone XR / 11',
        productTypes: ['iPhone11,8', 'iPhone12,1'],
        screenSize: { width: 414, height: 896 },
        passcodeKeypad: {
            columnX: [114, 211, 304],
            rowY: [295, 466, 571, 680],
        },
        tiktok: {
            profileTab: { x: 372, y: 840 },
            homeTab: { x: 41, y: 840 },
            accountSwitcher: { x: 207, y: 182 },
            create: { x: 207, y: 837 },
            upload: { x: 33, y: 830 },
            selectMultiple: { x: 24, y: 813 },
            useLayout: { x: 24, y: 684 },
            picker: {
                circleX: 117,
                columnStep: 138,
                firstY: 658,
                trayY: 523,
                rowStep: 138,
                cellX: 69,
                cellStep: 138,
                cellY: 706,
            },
            pickerNext: { x: 306, y: 812 },
            editorNext: { x: 306, y: 832 },
            caption: { x: 120, y: 260 },
            keyboardBack: { x: 22, y: 66 },
            draft: { x: 108, y: 825 },
            finish: { x: 306, y: 825 },
            like: { x: 383, y: 471 },
            save: { x: 383, y: 603 },
            profileBack: { x: 29, y: 70 },
            playerBack: { x: 22, y: 70 },
            // Not measured: the SE's spot moved by the XR's wider screen and 28 pt lower status bar.
            search: { x: 386, y: 70 },
            swipe: { x: 207, startY: 740, adStartY: 560, endY: 200, durationMs: 450 },
        },
        // Measured on an iPhone XR, Facebook iOS app in French (2026-11).
        facebook: {
            reelsTab: { x: 112, y: 848 },
            swipe: { x: 207, startY: 620, endY: 200, durationMs: 380 },
        },
    },
} satisfies Record<string, DeviceCoordinates>;

export type CoordinateProfile = keyof typeof DEVICE_COORDINATES;
export type DeviceProfileName = CoordinateProfile;
export const DEFAULT_DEVICE_PROFILE = DEFAULT_COORDINATE_PROFILE;

export interface CoordinateProfileSummary {
    name: CoordinateProfile;
    displayName: string;
    productTypes: readonly string[];
    screenSize: DeviceCoordinates['screenSize'];
}

export function coordinateProfiles(): CoordinateProfileSummary[] {
    return Object.entries(DEVICE_COORDINATES).map(([name, coordinates]) => ({
        name: name as CoordinateProfile,
        displayName: coordinates.displayName,
        productTypes: [...coordinates.productTypes],
        screenSize: { ...coordinates.screenSize },
    }));
}

export function profileForProductType(productType: string | undefined): CoordinateProfile | undefined {
    if (!productType) return;
    return coordinateProfiles().find(({ productTypes }) => productTypes.includes(productType))?.name;
}

export function modelNameForProductType(productType: string | undefined): string | undefined {
    if (!productType) return;
    return coordinateProfiles().find(({ productTypes }) => productTypes.includes(productType))?.displayName;
}

export function coordinatesForProfile(profile: string = DEFAULT_COORDINATE_PROFILE): DeviceCoordinates {
    if (!(profile in DEVICE_COORDINATES)) {
        throw new Error(`Unknown coordinate profile "${profile}". Add it to src/devices/coordinates.ts.`);
    }
    return DEVICE_COORDINATES[profile as CoordinateProfile];
}

// The single-tap TikTok targets a devices.json entry may re-point with its
// `coordinates` map (hand-edited; there is no dashboard editor). The picker
// grid, swipe vector and passcode keypad are not single points and stay
// profile-level.
export const CALIBRATABLE_POINTS = [
    'profileTab', 'homeTab', 'accountSwitcher', 'create', 'upload', 'selectMultiple', 'useLayout',
    'pickerNext', 'editorNext', 'caption', 'keyboardBack', 'draft', 'finish', 'like', 'save',
] as const;

export type CalibratablePoint = typeof CALIBRATABLE_POINTS[number];

/** Per-device overrides for the calibratable points, stored on the devices.json entry. */
export type DeviceCoordinateOverrides = Partial<Record<CalibratablePoint, Point>>;

/** The profile's coordinates with any per-device single-tap overrides applied. */
export function resolveDeviceCoordinates(
    profile: string | undefined,
    overrides: DeviceCoordinateOverrides | undefined,
): DeviceCoordinates {
    const base = coordinatesForProfile(profile);
    if (!overrides) return base;
    const tiktok = { ...base.tiktok };
    for (const name of CALIBRATABLE_POINTS) {
        const point = overrides[name];
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
            tiktok[name] = { x: Math.round(point.x), y: Math.round(point.y) };
        }
    }
    return { ...base, tiktok };
}

/** Validate an override map: known keys only, integer points within the profile's screen. */
export function validateCoordinateOverrides(
    value: unknown,
    profile: string | undefined,
): DeviceCoordinateOverrides {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('coordinates must be an object');
    const { width, height } = coordinatesForProfile(profile).screenSize;
    const result: DeviceCoordinateOverrides = {};
    for (const [key, point] of Object.entries(value as Record<string, unknown>)) {
        if (!CALIBRATABLE_POINTS.includes(key as CalibratablePoint)) throw new Error(`Unknown calibratable point "${key}"`);
        if (!point || typeof point !== 'object') throw new Error(`${key} must be a {x, y} point`);
        const { x, y } = point as { x: unknown; y: unknown };
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
            throw new Error(`${key} x and y must be numbers`);
        }
        if (x < 0 || y < 0 || x > width || y > height) {
            throw new Error(`${key} (${x}, ${y}) is outside the ${width}×${height} screen`);
        }
        result[key as CalibratablePoint] = { x: Math.round(x), y: Math.round(y) };
    }
    return result;
}
