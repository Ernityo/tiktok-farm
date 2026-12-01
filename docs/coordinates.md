# Coordinate profiles

**Short answer to "can people add coordinate configs?":** not at runtime. A
coordinate profile is a compiled constant in the source. `devices.json` only
*selects* one that already exists. Adding a new layout means editing two files
and redeploying. Profiles shipping today: `iphone8` (375 × 667) and `iphonexr` (414 × 896, iPhone XR / 11).

## What a profile is

A profile is a full set of tap targets for one screen geometry, in
**points** (not pixels), defined by the `DeviceCoordinates` interface in
`src/devices/coordinates.ts`:

- `screenSize` — `{ width, height }` in points
- `passcodeKeypad` — column x's and row y's where the passcode keys are
  expected. The unlock reads the keys off the screen and taps those; it only
  compares them with this (a warning when they differ by more than 12 pt)
- `tiktok` — every tap/swipe the built‑in TikTok plugin uses (tabs, create,
  media picker grid, caption field, like/save, feed swipe, …)

```ts
export const DEVICE_COORDINATES = {
  iphone8: {
    displayName: 'iPhone 8',
    productTypes: ['iPhone10,1', 'iPhone10,4'],   // iPhone 8 / 8 Plus
    screenSize: { width: 375, height: 667 },
    passcodeKeypad: { columnX: [103, 191, 275], rowY: [220, 347, 425, 506] },
    tiktok: { profileTab: { x: 338, y: 656 }, /* … */ },
  },
} satisfies Record<string, DeviceCoordinates>;

export const DEFAULT_COORDINATE_PROFILE = 'iphone8';
```

`iphone8` (375 × 667) also fits the iPhone SE 2/3 and iPhone 7 — identical
screen geometry.

## How selection works

- `devices.json` → `"coordinateProfile": "<key>"` picks a profile.
- No `coordinateProfile` → `DEFAULT_COORDINATE_PROFILE` (`iphone8`).
- An unknown key throws at load:
  `Unknown coordinate profile "…". Add it to src/devices/coordinates.ts.`
- `coordinateProfiles()` powers the picker in the registration UI;
  `profileForProductType(productType)` can auto‑suggest a profile if the
  device's `productType` is listed in some profile's `productTypes`.

## Adding a profile (e.g. iPhone 13/14, 390 × 844)

1. **`src/devices/coordinates.ts`** — add a key to `DEVICE_COORDINATES`:

   ```ts
   iphone13: {
     displayName: 'iPhone 13/14',
     productTypes: ['iPhone14,5', 'iPhone14,7'],
     screenSize: { width: 390, height: 844 },
     passcodeKeypad: { columnX: [/* … */], rowY: [/* … */] },
     tiktok: { /* every field, re-measured for this screen */ },
   },
   ```

2. **`src/tiktok/coordinates.ts`** — mirror the same `tiktok` block and
   `passcodeKeypad` under the same key. (The standalone TikTok entrypoints load
   their coordinates from this second, self‑contained copy so they can run as
   bare `tsx` scripts. Keep the two in sync.)

3. `npm run typecheck && npm test`, redeploy `web` + `worker`, then set
   `"coordinateProfile": "iphone13"` on the matching `devices.json` entries.

### Measuring coordinates

Take a frame on the device page (**Take new frame**), or
`GET /api/devices/:udid/last-frame`. The image is in pixels; divide by the
screen scale (2× or 3×) to get points. Read off each target's centre. Verify
by tapping it with the agent's `phone_tap` MCP tool and taking a new frame.

## Changing a coordinate

There is no editor in the dashboard (the old **Touch points** screen is gone).
Coordinates are changed by hand:

- **For every phone on a profile** — edit the value in the profile in
  `src/devices/coordinates.ts`, and the same value in `src/tiktok/coordinates.ts`
  if it is in the `tiktok` block or `passcodeKeypad`. Measure it as in
  [Measuring coordinates](#measuring-coordinates). Then `npm run typecheck &&
  npm test` and restart the services that tap the phone (`web`, `worker`, and
  any running agent/MCP server).
- **For one phone only** — add a `coordinates` map to its `devices.json` entry
  (see below). Runs read `devices.json` when they start, so the next run
  picks it up; restart anything that holds a phone session open (e.g. the
  agent/MCP server) to apply it there.

## Per‑device overrides (`devices.json`)

The **15 single‑tap TikTok targets** — `profileTab`, `homeTab`,
`accountSwitcher`, `create`, `upload`, `selectMultiple`, `useLayout`,
`pickerNext`, `editorNext`, `caption`, `keyboardBack`, `draft`, `finish`,
`like`, `save` — can be re‑pointed for one device with a `coordinates` map on
its `devices.json` entry. It is merged over the selected profile at runtime
(`resolveDeviceCoordinates`); targets you leave out use the profile value:

```jsonc
{ "name": "Phone 12", "coordinateProfile": "iphone8",
  "coordinates": { "like": { "x": 350, "y": 320 }, "create": { "x": 190, "y": 642 } } }
```

The map is checked when `devices.json` is loaded: unknown keys or points off
the profile's screen are an error. There is no API to edit it —
`PATCH /api/devices/:udid` ignores a `coordinates` field and keeps whatever
map is in the file. Removing the device deletes its map with the rest of its
entry.

The `picker` grid, `swipe` vector and `passcodeKeypad` are not single points and
stay profile‑level — add a new profile for a materially different layout.

## Why adding a whole profile still needs code

The profile map is a typed `const` so the compiler can guarantee every field
exists and every `devices.json` reference resolves. A JSON/env‑loaded profile
source (validated at startup, same shape) would be a reasonable contribution.
Until then, treat new device geometries as a small PR against
`src/devices/coordinates.ts` + `src/tiktok/coordinates.ts`.

A plugin **cannot** currently register its own coordinate profiles; the
`tiktok` block is specific to the built‑in plugin. A third‑party plugin that
needs screen‑relative taps should ship its own coordinate map inside the
package and key it on `device.productType` or its own `pluginData`.
