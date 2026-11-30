// TikTok's comment sheet, for the shared comment flow
// (src/agent/comment-flow.ts). The comment bubble comes from the right-rail
// detection (src/tiktok/engagement-controls.ts), the same one that finds the
// heart and the bookmark.
//
// NOT CONFIRMED ON A SCREENSHOT YET: there is no TikTok comment sheet in
// test/fixtures or test/bench-screens. What is assumed, from TikTok's French
// app and its brand colours:
//   - the empty text box at the bottom of the sheet reads "Ajouter un
//     commentaire..." (the regex also takes "Ajoute un commentaire" and the
//     English "Add comment" / "Add a comment...");
//   - once text is typed, a red/pink round send button with an up arrow shows
//     right of the box (`sendColour: 'red'`);
//   - the sheet covers the right rail, so the rail coming back means the sheet
//     is closed.
// Check all three against the screenshots listed in docs/bench-screens.md
// ("TikTok comment sheet and creator profile") before trusting a real run.

import type { CommentSheetSpec } from '../agent/comment-flow.js';
import type { AppContext } from '../agent/session.js';
import { detectEngagementControls } from './engagement-controls.js';

/** The empty text box's placeholder (unconfirmed, see above). */
export const TIKTOK_COMMENT_PLACEHOLDER = /ajout(?:er|ez|e)?\s+un\s+commentaire|add\s+(?:a\s+)?comment/i;

async function rail(context: AppContext) {
    const tiktok = context.coordinates.tiktok;
    return detectEngagementControls(await context.screenshot(), context.scale, { expectedGapPt: tiktok.save.y - tiktok.like.y });
}

export const TIKTOK_COMMENT_SHEET: CommentSheetSpec = {
    label: 'TikTok',
    async commentButton(context) {
        return (await rail(context))?.comment;
    },
    placeholder: TIKTOK_COMMENT_PLACEHOLDER,
    sendColour: 'red',
    // The heart / comment / bookmark rail is back in full: the sheet is gone.
    async onFeed(context) {
        return (await rail(context)) !== undefined;
    },
};
