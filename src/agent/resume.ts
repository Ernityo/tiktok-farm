// Lists accounts paused after a verification screen, or clears a pause once
// you have looked at the phone:
//
//   npm run agent:resume                       # list pauses
//   npm run agent:resume -- --account @handle  # clear that account's pauses
//   npm run agent:resume -- --udid <udid>      # clear every pause on a phone

import { parseArgs } from 'node:util';

import { normalizeHandle } from '../tiktok/niche.js';
import { describePause, loadPauses, resumeAccounts } from './verification.js';

const { values } = parseArgs({ options: { account: { type: 'string' }, udid: { type: 'string' } } });

if (!values.account && !values.udid) {
    const pauses = await loadPauses();
    console.log(pauses.length ? pauses.map((pause) => `- ${describePause(pause)}`).join('\n') : 'No paused accounts.');
} else {
    const removed = await resumeAccounts({
        ...(values.account ? { account: normalizeHandle(values.account) } : {}),
        ...(values.udid ? { udid: values.udid } : {}),
    });
    console.log(removed.length ? `Resumed:\n${removed.map((pause) => `- ${describePause(pause)}`).join('\n')}` : 'Nothing matched; no pause cleared.');
}
