const CONNECTION_LOST = /ECONNREFUSED|ECONNRESET|socket hang up|other side closed|Could not proxy command to the remote server/i;

/**
 * True when an Appium/WDA error means the local WDA port forward went away
 * (WDA exited on the phone), as opposed to a slow or failed command. Looks
 * through `cause` too: a direct WDA request fails with "fetch failed" and
 * keeps the socket error there.
 */
export function isWdaConnectionLost(error: unknown): boolean {
    for (let current = error, depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
        const code = (current as { code?: unknown }).code;
        const message = current instanceof Error ? `${current.message} ${typeof code === 'string' ? code : ''}` : String(current);
        if (CONNECTION_LOST.test(message)) return true;
        if (!(current instanceof Error)) return false;
        current = current.cause;
    }
    return false;
}

export const WDA_LOST_DURING_VERIFY = 'WebDriverAgent stopped during the touch check and did not come back. '
    + 'This is usually a second WDA launch on the same phone (another terminal running wda:start, wda:prepare or wda:service, '
    + 'Xcode running a test target, or a separate Appium script) or a beta Xcode. '
    + 'Close anything else that talks to the phone, run "Register and prepare WDA" again, then verify.';
