// The raw WebDriverAgent HTTP client of one phone: requests, sessions,
// settings, /screenshot and the MJPEG server. No gesture or app logic here.
// WdaHands (hands/wda-hands.ts) and the WDA eyes of a phone share one. The
// WDA-only tools (the registration wizard, agent:frame-check) use it directly.

import { RemoteDeviceError, type ScreenInfo } from '../phone.js';

export const DEFAULT_WDA_TIMEOUT_MS = 10_000;

interface WdaPayload<T> {
    value: T;
}

const HEADER_END = Buffer.from('\r\n\r\n');

/**
 * The first part of WDA's multipart MJPEG body:
 * `--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: N\r\n\r\n<N bytes>`.
 */
async function readFirstJpeg(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Buffer> {
    let buffered = Buffer.alloc(0);
    let start = -1;
    let length = -1;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new RemoteDeviceError('WDA video stream ended before a full frame');
        buffered = Buffer.concat([buffered, value]);
        if (start < 0) {
            const end = buffered.indexOf(HEADER_END);
            if (end < 0) continue;
            const match = /content-length:\s*(\d+)/i.exec(buffered.subarray(0, end).toString('latin1'));
            if (!match) throw new RemoteDeviceError('WDA video frame has no Content-Length');
            start = end + HEADER_END.length;
            length = Number(match[1]);
        }
        if (buffered.length >= start + length) return Buffer.from(buffered.subarray(start, start + length));
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export interface WdaClientOptions {
    wdaUrl: string;
    mjpegUrl: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

export class WdaClient {
    readonly wdaUrl: string;
    readonly mjpegUrl: string;
    readonly fetch: typeof fetch;
    readonly timeoutMs: number;

    constructor({ wdaUrl, mjpegUrl, fetchImpl = fetch, timeoutMs = DEFAULT_WDA_TIMEOUT_MS }: WdaClientOptions) {
        this.wdaUrl = wdaUrl.replace(/\/$/, '');
        this.mjpegUrl = mjpegUrl.replace(/\/$/, '');
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
    }

    async request(pathname: string, options: RequestInit = {}): Promise<Response> {
        // WDA answers a bodyless POST with an empty 400, so give command
        // endpoints like /wda/homescreen and /wda/lock an empty JSON object.
        if (options.method === 'POST' && options.body === undefined) {
            options = { ...options, headers: { 'content-type': 'application/json', ...options.headers }, body: '{}' };
        }
        let response: Response;
        try {
            response = await this.fetch(`${this.wdaUrl}${pathname}`, {
                ...options,
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        } catch (error) {
            // Keep the cause: Node's fetch only says "fetch failed", the
            // ECONNREFUSED of a closed port forward is in error.cause.
            throw new RemoteDeviceError(`WebDriverAgent is unavailable: ${errorMessage(error)}`, { cause: error });
        }
        if (!response.ok) {
            const detail = await response.text();
            const error = new RemoteDeviceError(`WebDriverAgent returned ${response.status}${detail ? `: ${detail}` : ''}`);
            error.status = response.status;
            throw error;
        }
        return response;
    }

    postJson(pathname: string, body: unknown): Promise<Response> {
        return this.request(pathname, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    /** Screen size in points and the scale (GET /wda/screen). */
    async screenInfo(): Promise<ScreenInfo> {
        const response = await this.request('/wda/screen');
        const payload = await response.json() as WdaPayload<ScreenInfo>;
        return payload.value;
    }

    /** WDA /screenshot (PNG). */
    async screenshot(): Promise<Buffer> {
        const response = await this.request('/screenshot');
        const payload = await response.json() as WdaPayload<unknown>;
        if (typeof payload.value !== 'string') {
            throw new RemoteDeviceError('WebDriverAgent returned an invalid screenshot');
        }
        return Buffer.from(payload.value, 'base64');
    }

    /**
     * One JPEG off WDA's MJPEG server: connect, read the first frame, disconnect.
     * WDA only captures while a client is connected, so the frame was taken
     * after this call started (unless another viewer, e.g. the dashboard's live
     * view, was already connected: then it can be up to one frame older). It skips
     * the PNG re-encode and base64 of /screenshot.
     */
    async streamFrame(timeoutMs = this.timeoutMs): Promise<Buffer> {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(new RemoteDeviceError(`No MJPEG frame within ${timeoutMs} ms`)), timeoutMs);
        try {
            let response: Response;
            try {
                response = await this.fetch(`${this.mjpegUrl}/`, { signal: abort.signal });
            } catch (error) {
                throw new RemoteDeviceError(`WDA video stream is unavailable: ${errorMessage(error)}`);
            }
            if (!response.ok || !response.body) throw new RemoteDeviceError(`WDA video stream returned ${response.status}`);
            const reader = response.body.getReader();
            try {
                return await readFirstJpeg(reader);
            } catch (error) {
                throw error instanceof RemoteDeviceError ? error : new RemoteDeviceError(`WDA video stream broke: ${errorMessage(error)}`);
            }
        } finally {
            clearTimeout(timer);
            abort.abort();
        }
    }

    /** The MJPEG live view; `signal` closes it when the viewer leaves. */
    async mjpegStream(signal?: AbortSignal): Promise<Response> {
        // A connect deadline for the handshake, then hand the stream over to the
        // caller's signal so it lives exactly as long as the client stays connected.
        const connect = new AbortController();
        const timer = setTimeout(() => connect.abort(new RemoteDeviceError('WDA video stream did not connect in time')), this.timeoutMs);
        const combined = signal ? AbortSignal.any([signal, connect.signal]) : connect.signal;
        let response: Response;
        try {
            response = await this.fetch(`${this.mjpegUrl}/`, { signal: combined });
        } catch (error) {
            throw new RemoteDeviceError(`WDA video stream is unavailable: ${errorMessage(error)}`);
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok || !response.body) {
            throw new RemoteDeviceError(`WDA video stream returned ${response.status}`);
        }
        return response;
    }

    // ---- sessions and settings ----

    /** Sets WDA settings on one session (POST /session/:id/appium/settings: WDA's own route, no Appium involved). */
    async setSessionSettings(sessionId: string, settings: Record<string, unknown>): Promise<void> {
        await this.postJson(`/session/${sessionId}/appium/settings`, { settings });
    }

    /** WDA's settings as one session sees them (GET /session/:id/appium/settings). */
    async sessionSettings(sessionId: string): Promise<Record<string, unknown>> {
        const payload = await (await this.request(`/session/${sessionId}/appium/settings`)).json() as WdaPayload<Record<string, unknown>>;
        return payload.value;
    }

    /** The id of the session WDA has open now (it keeps at most one), if any. */
    async activeSessionId(): Promise<string | undefined> {
        const status = await (await this.request('/status')).json() as { sessionId?: string | null };
        return status.sessionId ?? undefined;
    }

    /**
     * Opens a WDA session (POST /session). WDA keeps one session: opening one
     * ends the session open before it (terminating its app if that session
     * was opened with shouldTerminateApp). `capabilities` are WDA's own
     * (bundleId, forceAppLaunch, shouldTerminateApp, ...: see
     * WebDriverAgentLib/Utilities/FBCapabilities.m); with a bundleId, WDA
     * launches or activates that app before answering. See apps/wda-app-session.ts.
     */
    async createSession(capabilities: Record<string, unknown> = {}): Promise<string> {
        const response = await this.postJson('/session', { capabilities: { firstMatch: [capabilities], alwaysMatch: {} } });
        const payload = await response.json() as { sessionId?: string; value?: { sessionId?: string } };
        const sessionId = payload.sessionId ?? payload.value?.sessionId;
        if (!sessionId) throw new RemoteDeviceError('WebDriverAgent did not return a session id');
        return sessionId;
    }

    /** Ends a WDA session (DELETE /session/:id); WDA closes its app when it was opened with shouldTerminateApp. */
    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/session/${sessionId}`, { method: 'DELETE' });
    }

    /** False once WDA no longer has this session (another one replaced it, or WDA restarted). */
    async isSessionAlive(sessionId: string): Promise<boolean> {
        try {
            await this.request(`/session/${sessionId}`);
            return true;
        } catch (error) {
            // An unreachable WDA is not "session ended": let the caller see it.
            if (error instanceof RemoteDeviceError && error.status !== undefined) return false;
            throw error;
        }
    }

    /**
     * Runs `use` with a WDA session: the one open now (never replaced, so an
     * app session another process holds keeps going), else a short-lived one
     * without an app that is deleted afterwards (deleting it closes nothing).
     */
    async withSession<T>(use: (sessionId: string) => Promise<T>): Promise<T> {
        const running = await this.activeSessionId();
        const sessionId = running ?? await this.createSession();
        try {
            return await use(sessionId);
        } finally {
            if (!running) await this.deleteSession(sessionId).catch(() => {});
        }
    }

    /** `use` in the given session, else in the running or a short-lived one. */
    inSession<T>(sessionId: string | undefined, use: (sessionId: string) => Promise<T>): Promise<T> {
        return sessionId ? use(sessionId) : this.withSession(use);
    }
}
