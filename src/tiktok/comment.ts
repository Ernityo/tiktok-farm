// TikTok's comment sheet, for the shared comment flow
// (src/agent/comment-flow.ts). The comment bubble comes from the right-rail
// detection (src/tiktok/engagement-controls.ts), the same one that finds the
// heart and the bookmark.
//
// Seen on a real TikTok sheet (iPhone 11 Pro Max, iOS 27.2.1, French app, 2026-12-01, nothing typed):
//   - the empty box at the bottom of the sheet reads "Ajouter un commentaire..." (the regex also takes
//     "Ajoute un commentaire" and the English "Add comment" / "Add a comment...");
//   - once the box is tapped it rides above the keyboard, under a row of emoji, with a pink round send
//     button (up arrow) on its right, pale while the box is empty (findSendButton ignores the pale one);
//     the active (typed) colour is still to be checked, `sendColour: 'red'` assumes TikTok's red/pink;
//   - TikTok's keyboard is the system one without the emoji key in the bottom row
//     (keyboards/iphone1242-fr-azerty-glass-tiktok);
//   - the sheet covers the right rail, so the rail coming back means the sheet is closed.

import type { CommentSheetSpec } from '../agent/comment-flow.js';
import type { AppContext } from '../agent/session.js';
import { detectEngagementControls } from './engagement-controls.js';

/** The empty text box's placeholder (seen on iOS 27, see above). */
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
