export {};

interface DeviceConnectionStatus {
    physical: 'connected' | 'disconnected';
    wda: 'disconnected' | 'connecting' | 'unlock-required' | 'ready' | 'error';
    appium: 'ready' | 'unavailable';
    message: string;
}

interface Point {
    x: number;
    y: number;
}

interface PostRun {
    status: 'idle' | 'running' | 'succeeded' | 'failed';
    destination: 'draft' | 'publish' | null;
    logs: string[];
}

interface DeviceSchedule {
    id: string;
    status: 'active' | 'paused' | 'completed' | 'cancelled';
    taskType: 'doomscroll' | 'post' | 'warmup' | 'reels-doomscroll' | 'instagram-reels-doomscroll';
    timing: { kind: string; localTime?: string; timezone?: string; weekdays?: number[]; runAt?: string };
    nextRunAt: string | null;
    payload: {
        type: 'doomscroll' | 'post' | 'reels-doomscroll' | 'instagram-reels-doomscroll';
        destination?: 'draft' | 'publish';
        account?: string;
        durationMinutes?: number;
        personality?: string;
        apps?: string[];
    };
}

interface DeviceExecution {
    id: string;
    taskType: 'doomscroll' | 'post' | 'warmup' | 'reels-doomscroll' | 'instagram-reels-doomscroll';
    status: string;
    scheduledFor: string;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
}

function element<T extends Element>(selector: string): T {
    const value = document.querySelector<T>(selector);
    if (!value) throw new Error(`Missing element: ${selector}`);
    return value;
}

const udid = decodeURIComponent(location.pathname.split('/').filter(Boolean).at(-1) ?? '');
const elements = {
    screen: element<HTMLImageElement>('#screen'),
    screenEmpty: element<HTMLElement>('#screen-empty'),
    frameAge: element<HTMLElement>('#frame-age'),
    status: element<HTMLElement>('#status'),
    statusText: element<HTMLElement>('#status span:last-child'),
    refresh: element<HTMLButtonElement>('#refresh'),
    takeFrame: element<HTMLButtonElement>('#take-frame'),
    openPost: element<HTMLButtonElement>('#open-post'),
    openDoomscroll: element<HTMLButtonElement>('#open-doomscroll'),
    doomscrollDialog: element<HTMLDialogElement>('#doomscroll-dialog'),
    closeDoomscroll: element<HTMLButtonElement>('#close-doomscroll'),
    cancelDoomscroll: element<HTMLButtonElement>('#cancel-doomscroll'),
    doomscrollDuration: element<HTMLInputElement>('#doomscroll-duration'),
    doomscrollDurationButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('[data-doomscroll-duration]')),
    postDialog: element<HTMLDialogElement>('#post-dialog'),
    postForm: element<HTMLFormElement>('#post-form'),
    closePost: element<HTMLButtonElement>('#close-post'),
    cancelPost: element<HTMLButtonElement>('#cancel-post'),
    submitPost: element<HTMLButtonElement>('#submit-post'),
    media: element<HTMLInputElement>('#media'),
    mediaList: element<HTMLOListElement>('#media-list'),
    musicUrl: element<HTMLInputElement>('#music-url'),
    caption: element<HTMLTextAreaElement>('#caption'),
    postAccount: element<HTMLSelectElement>('#post-account'),
    publishConfirm: element<HTMLElement>('#publish-confirm'),
    confirmPublish: element<HTMLInputElement>('#confirm-publish'),
    postResult: element<HTMLElement>('#post-result'),
    doomscrollForm: element<HTMLFormElement>('#doomscroll-form'),
    doomscrollRecurring: element<HTMLInputElement>('#doomscroll-recurring'),
    doomscrollStartOptions: element<HTMLElement>('#doomscroll-start-options'),
    doomscrollStartKind: element<HTMLSelectElement>('#doomscroll-start-kind'),
    doomscrollOnceFields: element<HTMLElement>('#doomscroll-once-fields'),
    doomscrollRecurringFields: element<HTMLElement>('#doomscroll-recurring-fields'),
    doomscrollFrequency: element<HTMLSelectElement>('#doomscroll-frequency'),
    doomscrollWeekdayFields: element<HTMLElement>('#doomscroll-weekday-fields'),
    doomscrollWeekdayInputs: Array.from(document.querySelectorAll<HTMLInputElement>('#doomscroll-weekday-fields input[type="checkbox"]')),
    doomscrollRunWindowField: element<HTMLElement>('#doomscroll-run-window-field'),
    doomscrollScheduleKind: element<HTMLInputElement>('#doomscroll-schedule-kind'),
    doomscrollWeekdays: element<HTMLInputElement>('#doomscroll-weekdays'),
    doomscrollRunAt: element<HTMLInputElement>('#doomscroll-run-at'),
    doomscrollRunAtIso: element<HTMLInputElement>('#doomscroll-run-at-iso'),
    timezoneInputs: Array.from(document.querySelectorAll<HTMLInputElement>('.browser-timezone')),
    postRecurring: element<HTMLInputElement>('#post-recurring'),
    postStartOptions: element<HTMLElement>('#post-start-options'),
    postStartKind: element<HTMLSelectElement>('#post-start-kind'),
    postOnceFields: element<HTMLElement>('#post-once-fields'),
    postRecurringFields: element<HTMLElement>('#post-recurring-fields'),
    postFrequency: element<HTMLSelectElement>('#post-frequency'),
    postWeekdayFields: element<HTMLElement>('#post-weekday-fields'),
    postWeekdayInputs: Array.from(document.querySelectorAll<HTMLInputElement>('#post-weekday-fields input[type="checkbox"]')),
    postRunWindowField: element<HTMLElement>('#post-run-window-field'),
    postRunAt: element<HTMLInputElement>('#post-run-at'),
    postLocalTime: element<HTMLInputElement>('#post-local-time'),
    postRunWindow: element<HTMLInputElement>('#post-run-window'),
    accountsForm: element<HTMLFormElement>('#accounts-form'),
    deviceAccounts: element<HTMLInputElement>('#device-accounts'),
    accountsResult: element<HTMLElement>('#accounts-result'),
    accountsDialog: element<HTMLDialogElement>('#accounts-dialog'),
    openAccounts: element<HTMLButtonElement>('#open-accounts'),
    closeAccounts: element<HTMLButtonElement>('#close-accounts'),
    nichesDialog: element<HTMLDialogElement>('#niches-dialog'),
    nichesForm: element<HTMLFormElement>('#niches-form'),
    openNiches: element<HTMLButtonElement>('#open-niches'),
    closeNiches: element<HTMLButtonElement>('#close-niches'),
    nicheAccount: element<HTMLSelectElement>('#niche-account'),
    nicheDescription: element<HTMLTextAreaElement>('#niche-description'),
    nicheKeywords: element<HTMLInputElement>('#niche-keywords'),
    nicheAvoid: element<HTMLInputElement>('#niche-avoid'),
    nichePersona: element<HTMLTextAreaElement>('#niche-persona'),
    nicheClear: element<HTMLButtonElement>('#niche-clear'),
    nichesResult: element<HTMLElement>('#niches-result'),
    passcodeDialog: element<HTMLDialogElement>('#passcode-dialog'),
    openPasscode: element<HTMLButtonElement>('#open-passcode'),
    closePasscode: element<HTMLButtonElement>('#close-passcode'),
    removeDialog: element<HTMLDialogElement>('#remove-dialog'),
    openRemove: element<HTMLButtonElement>('#open-remove'),
    closeRemove: element<HTMLButtonElement>('#close-remove'),
    deviceSchedules: element<HTMLElement>('#device-schedules'),
    deviceExecutions: element<HTMLElement>('#device-executions'),
    tasksDialog: element<HTMLDialogElement>('#tasks-dialog'),
    openTasks: element<HTMLButtonElement>('#open-tasks'),
    closeTasks: element<HTMLButtonElement>('#close-tasks'),
    passcodeForm: element<HTMLFormElement>('#passcode-form'),
    devicePasscode: element<HTMLInputElement>('#device-passcode'),
    passcodeClear: element<HTMLButtonElement>('#passcode-clear'),
    passcodeState: element<HTMLElement>('#passcode-state'),
    passcodeResult: element<HTMLElement>('#passcode-result'),
    portsDialog: element<HTMLDialogElement>('#ports-dialog'),
    openPorts: element<HTMLButtonElement>('#open-ports'),
    closePorts: element<HTMLButtonElement>('#close-ports'),
    portsForm: element<HTMLFormElement>('#ports-form'),
    wdaRemotePort: element<HTMLInputElement>('#wda-remote-port'),
    mjpegRemotePort: element<HTMLInputElement>('#mjpeg-remote-port'),
    portsRandom: element<HTMLButtonElement>('#ports-random'),
    portsResult: element<HTMLElement>('#ports-result'),
    openCalibrate: element<HTMLButtonElement>('#open-calibrate'),
    calibrateDialog: element<HTMLDialogElement>('#calibrate-dialog'),
    closeCalibrate: element<HTMLButtonElement>('#close-calibrate'),
    calScreen: element<HTMLImageElement>('#cal-screen'),
    calMarkers: element<HTMLElement>('#cal-markers'),
    calPoints: element<HTMLElement>('#cal-points'),
    calStatus: element<HTMLElement>('#cal-status'),
    calProfile: element<HTMLElement>('#cal-profile'),
    calResetAll: element<HTMLButtonElement>('#cal-reset-all'),
    calCancel: element<HTMLButtonElement>('#cal-cancel'),
    calSave: element<HTMLButtonElement>('#cal-save'),
    removeDevice: element<HTMLButtonElement>('#remove-device'),
    removeResult: element<HTMLElement>('#remove-result'),
};

let orderedMedia: File[] = [];
let postPoll: number | undefined;
let connectionPoll: number | undefined;
let connectionChecking = false;
const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
elements.timezoneInputs.forEach((input) => { input.value = browserTimezone; });

function selectedWeekdays(inputs: HTMLInputElement[]): number[] {
    return inputs.filter(({ checked }) => checked).map(({ value }) => Number(value));
}

function updateDoomscrollSchedule(): void {
    const recurring = elements.doomscrollRecurring.checked;
    const kind = recurring ? elements.doomscrollFrequency.value : elements.doomscrollStartKind.value;
    elements.doomscrollScheduleKind.value = kind;
    elements.doomscrollWeekdays.value = selectedWeekdays(elements.doomscrollWeekdayInputs).join(',');
    elements.doomscrollStartOptions.hidden = recurring;
    elements.doomscrollOnceFields.hidden = recurring || kind !== 'once';
    elements.doomscrollRecurringFields.hidden = !recurring;
    elements.doomscrollWeekdayFields.hidden = !recurring || kind !== 'weekly';
    elements.doomscrollRunWindowField.hidden = kind === 'now';
    elements.doomscrollRunAt.required = kind === 'once';
}

function updatePostSchedule(): void {
    const recurring = elements.postRecurring.checked;
    const kind = recurring ? elements.postFrequency.value : elements.postStartKind.value;
    elements.postStartOptions.hidden = recurring;
    elements.postOnceFields.hidden = recurring || kind !== 'once';
    elements.postRecurringFields.hidden = !recurring;
    elements.postWeekdayFields.hidden = !recurring || kind !== 'weekly';
    elements.postRunWindowField.hidden = kind === 'now';
    elements.postRunAt.required = kind === 'once';
}

elements.doomscrollRecurring.addEventListener('change', updateDoomscrollSchedule);
elements.doomscrollStartKind.addEventListener('change', updateDoomscrollSchedule);
elements.doomscrollFrequency.addEventListener('change', updateDoomscrollSchedule);
elements.doomscrollWeekdayInputs.forEach((input) => input.addEventListener('change', updateDoomscrollSchedule));
elements.postRecurring.addEventListener('change', updatePostSchedule);
elements.postStartKind.addEventListener('change', updatePostSchedule);
elements.postFrequency.addEventListener('change', updatePostSchedule);
elements.doomscrollForm.addEventListener('submit', () => {
    updateDoomscrollSchedule();
    elements.doomscrollRunAtIso.value = elements.doomscrollRunAt.value
        ? new Date(elements.doomscrollRunAt.value).toISOString()
        : '';
});
elements.openDoomscroll.addEventListener('click', () => elements.doomscrollDialog.showModal());
elements.closeDoomscroll.addEventListener('click', () => elements.doomscrollDialog.close());
elements.cancelDoomscroll.addEventListener('click', () => elements.doomscrollDialog.close());
elements.doomscrollDurationButtons.forEach((button) => {
    button.addEventListener('click', () => {
        elements.doomscrollDuration.value = button.dataset.doomscrollDuration ?? '';
    });
});

// Facebook and Instagram Reels dialogs. Same scheduling fields as the TikTok
// doomscroll dialog, with ids prefixed "fbreels-" / "igreels-".
function wireReelsDialog(prefix: string): void {
    const id = <T extends Element>(name: string) => element<T>(`#${prefix}-${name}`);
    const dialog = id<HTMLDialogElement>('dialog');
    const form = id<HTMLFormElement>('form');
    const duration = id<HTMLInputElement>('duration');
    const recurringInput = id<HTMLInputElement>('recurring');
    const startOptions = id<HTMLElement>('start-options');
    const startKind = id<HTMLSelectElement>('start-kind');
    const onceFields = id<HTMLElement>('once-fields');
    const recurringFields = id<HTMLElement>('recurring-fields');
    const frequency = id<HTMLSelectElement>('frequency');
    const weekdayFields = id<HTMLElement>('weekday-fields');
    const weekdayInputs = Array.from(document.querySelectorAll<HTMLInputElement>(`#${prefix}-weekday-fields input[type="checkbox"]`));
    const runWindowField = id<HTMLElement>('run-window-field');
    const scheduleKind = id<HTMLInputElement>('schedule-kind');
    const weekdays = id<HTMLInputElement>('weekdays');
    const runAt = id<HTMLInputElement>('run-at');
    const runAtIso = id<HTMLInputElement>('run-at-iso');

    const updateSchedule = (): void => {
        const recurring = recurringInput.checked;
        const kind = recurring ? frequency.value : startKind.value;
        scheduleKind.value = kind;
        weekdays.value = selectedWeekdays(weekdayInputs).join(',');
        startOptions.hidden = recurring;
        onceFields.hidden = recurring || kind !== 'once';
        recurringFields.hidden = !recurring;
        weekdayFields.hidden = !recurring || kind !== 'weekly';
        runWindowField.hidden = kind === 'now';
        runAt.required = kind === 'once';
    };

    recurringInput.addEventListener('change', updateSchedule);
    startKind.addEventListener('change', updateSchedule);
    frequency.addEventListener('change', updateSchedule);
    weekdayInputs.forEach((input) => input.addEventListener('change', updateSchedule));
    form.addEventListener('submit', () => {
        updateSchedule();
        runAtIso.value = runAt.value ? new Date(runAt.value).toISOString() : '';
    });
    element<HTMLButtonElement>(`#open-${prefix}`).addEventListener('click', () => dialog.showModal());
    element<HTMLButtonElement>(`#close-${prefix}`).addEventListener('click', () => dialog.close());
    element<HTMLButtonElement>(`#cancel-${prefix}`).addEventListener('click', () => dialog.close());
    document.querySelectorAll<HTMLButtonElement>(`[data-${prefix}-duration]`).forEach((button) => {
        button.addEventListener('click', () => { duration.value = button.getAttribute(`data-${prefix}-duration`) ?? ''; });
    });
    document.addEventListener('htmx:afterRequest', (event) => {
        const detail = (event as CustomEvent<{ elt?: Element; successful?: boolean }>).detail;
        if (detail?.elt === form && detail.successful) dialog.close();
    });
}

wireReelsDialog('fbreels');
wireReelsDialog('igreels');

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function setStatus(message: string, state = ''): void {
    elements.status.className = `status ${state}`;
    elements.statusText.textContent = message;
}

async function jsonRequest<T>(url: string, options?: RequestInit): Promise<T> {
    const response = await fetch(url, options);
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
    return data;
}

// ---- Last frame ---------------------------------------------------------
// The page shows the last image any process captured from the phone (a file
// the server keeps, see src/devices/last-frame.ts) and re-reads it every few
// seconds, which costs the phone nothing. Only "Take new frame" asks the
// phone for an image.
const LAST_FRAME_POLL_MS = 3_000;
let shownCapturedAt = 0;
let shownFrameUrl: string | undefined;

function timeAgo(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours} h ago`;
    return `${Math.round(hours / 24)} days ago`;
}

function renderFrameAge(): void {
    elements.frameAge.textContent = shownCapturedAt
        ? `Captured ${timeAgo(Date.now() - shownCapturedAt)} · ${new Date(shownCapturedAt).toLocaleTimeString()}`
        : '';
}

/** Show `image` unless a newer frame is already on screen. */
function showFrame(image: Blob, capturedAt: number): void {
    if (!Number.isFinite(capturedAt) || capturedAt <= shownCapturedAt) return;
    shownCapturedAt = capturedAt;
    const url = URL.createObjectURL(image);
    elements.screen.src = url;
    if (shownFrameUrl) URL.revokeObjectURL(shownFrameUrl);
    shownFrameUrl = url;
    elements.screen.hidden = false;
    elements.screenEmpty.hidden = true;
    renderFrameAge();
}

async function loadLastFrame(): Promise<void> {
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(udid)}/last-frame`, { cache: 'no-store' });
        if (!response.ok) return;
        showFrame(await response.blob(), Number(response.headers.get('x-captured-at')));
    } catch {
        // Web server briefly away; the next poll tries again.
    }
}

async function takeFrame(): Promise<void> {
    elements.takeFrame.disabled = true;
    setStatus('Taking a new frame…', 'busy');
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(udid)}/frame`, { method: 'POST' });
        if (!response.ok) {
            const data = await response.json().catch(() => ({})) as { error?: string };
            throw new Error(data.error ?? `Request failed (${response.status})`);
        }
        showFrame(await response.blob(), Number(response.headers.get('x-captured-at')) || Date.now());
        setStatus('New frame taken', 'ready');
    } catch (error) {
        setStatus(errorMessage(error), 'error');
    } finally {
        elements.takeFrame.disabled = false;
    }
}

elements.takeFrame.addEventListener('click', () => void takeFrame());
void loadLastFrame();
setInterval(() => void loadLastFrame(), LAST_FRAME_POLL_MS);
setInterval(renderFrameAge, 1_000);

async function pollConnection(reloadWhenReady = false): Promise<void> {
    if (connectionChecking) return;
    connectionChecking = true;
    window.clearTimeout(connectionPoll);
    try {
        const connection = await jsonRequest<DeviceConnectionStatus>(
            `/api/devices/${encodeURIComponent(udid)}/connection`,
        );
        if (connection.wda === 'ready') {
            if (reloadWhenReady) {
                location.reload();
                return;
            }
            setStatus('Phone connected', 'ready');
            return;
        }
        const appium = connection.appium === 'ready' ? '' : ' Appium is unavailable.';
        setStatus(`${connection.message}.${appium}`.replace('..', '.'), connection.wda === 'error' ? 'error' : '');
        connectionPoll = window.setTimeout(() => void pollConnection(reloadWhenReady), 2_000);
    } catch (error) {
        setStatus(errorMessage(error), 'error');
        connectionPoll = window.setTimeout(() => void pollConnection(reloadWhenReady), 2_000);
    } finally {
        connectionChecking = false;
    }
}

function useDeviceSummary(summary: HTMLElement): void {
    const width = Number(summary.dataset.screenWidth);
    const height = Number(summary.dataset.screenHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    const name = summary.querySelector('h1')?.textContent;
    if (name) document.title = `${name} · iOS Automation`;
    void pollConnection();
}

document.addEventListener('htmx:afterSwap', () => {
    const summary = document.querySelector<HTMLElement>('#device-summary[data-screen-width]');
    if (summary) useDeviceSummary(summary);
});

document.addEventListener('htmx:afterRequest', (event) => {
    const detail = (event as CustomEvent<{ elt?: Element; successful?: boolean }>).detail;
    if (detail?.elt === elements.doomscrollForm && detail.successful) {
        elements.doomscrollDialog.close();
    }
});

elements.refresh.addEventListener('click', async () => {
    elements.refresh.disabled = true;
    window.clearTimeout(connectionPoll);
    setStatus('Restarting the phone connection…');
    try {
        await jsonRequest(`/api/devices/${encodeURIComponent(udid)}/reconnect`, { method: 'POST' });
        elements.refresh.disabled = false;
        void pollConnection(true);
    } catch (error) {
        setStatus(errorMessage(error), 'error');
        elements.refresh.disabled = false;
    }
});

function renderMedia(): void {
    elements.mediaList.replaceChildren(...orderedMedia.map((file, index) => {
        const item = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = `${index + 1}. ${file.name}`;
        const up = document.createElement('button');
        up.type = 'button'; up.textContent = '↑'; up.title = 'Move earlier'; up.disabled = index === 0;
        const down = document.createElement('button');
        down.type = 'button'; down.textContent = '↓'; down.title = 'Move later'; down.disabled = index === orderedMedia.length - 1;
        const remove = document.createElement('button');
        remove.type = 'button'; remove.textContent = 'Remove';
        up.addEventListener('click', () => { [orderedMedia[index - 1], orderedMedia[index]] = [orderedMedia[index]!, orderedMedia[index - 1]!]; renderMedia(); });
        down.addEventListener('click', () => { [orderedMedia[index], orderedMedia[index + 1]] = [orderedMedia[index + 1]!, orderedMedia[index]!]; renderMedia(); });
        remove.addEventListener('click', () => { orderedMedia.splice(index, 1); renderMedia(); });
        item.append(name, up, down, remove);
        return item;
    }));
}

function selectedDestination(): 'draft' | 'publish' {
    return (elements.postForm.elements.namedItem('destination') as RadioNodeList).value as 'draft' | 'publish';
}

function postTiming(): Record<string, unknown> {
    const kind = elements.postRecurring.checked ? elements.postFrequency.value : elements.postStartKind.value;
    if (kind === 'now') return { kind };
    if (kind === 'once') {
        if (!elements.postRunAt.value) throw new Error('Choose a one-time start date');
        return { kind, runAt: new Date(elements.postRunAt.value).toISOString() };
    }
    if (kind === 'daily') return { kind, localTime: elements.postLocalTime.value, timezone: browserTimezone };
    const weekdays = selectedWeekdays(elements.postWeekdayInputs);
    if (weekdays.length === 0) throw new Error('Choose at least one recurring day');
    return {
        kind: 'weekly', localTime: elements.postLocalTime.value, timezone: browserTimezone,
        weekdays,
    };
}

function updateDestination(): void {
    const publishing = selectedDestination() === 'publish';
    elements.publishConfirm.classList.toggle('visible', publishing);
    if (!publishing) elements.confirmPublish.checked = false;
    elements.submitPost.textContent = publishing ? 'Post publicly' : 'Save to Drafts';
}

async function pollPost(): Promise<void> {
    try {
        const run = await jsonRequest<PostRun>(`/api/devices/${encodeURIComponent(udid)}/posts/current`);
        elements.postResult.textContent = run.status === 'running'
            ? 'Post automation is running. Follow its live output in the Automation log.'
            : '';
        if (run.status === 'running') {
            postPoll = window.setTimeout(() => void pollPost(), 1000);
        } else {
            elements.submitPost.disabled = false;
            elements.postResult.textContent = run.status === 'succeeded'
                ? `Completed: ${run.destination === 'publish' ? 'post submitted' : 'draft saved'}.`
                : 'Automation failed. Review the Automation log and the phone screen.';
        }
    } catch (error) {
        elements.postResult.textContent = errorMessage(error);
        elements.submitPost.disabled = false;
    }
}

function formatDate(value: string | null): string {
    return value ? new Date(value).toLocaleString() : '—';
}

function taskActionButton(label: string, action: () => Promise<void>): HTMLButtonElement {
    const buttonElement = document.createElement('button');
    buttonElement.className = 'icon-button';
    buttonElement.type = 'button';
    buttonElement.textContent = label;
    buttonElement.addEventListener('click', () => {
        void (async () => {
            try {
                await action();
                await loadDeviceTasks();
            } catch (error) {
                window.alert(errorMessage(error));
            }
        })();
    });
    return buttonElement;
}

function taskTitle(taskType: DeviceSchedule['taskType'], payload?: DeviceSchedule['payload']): string {
    if (taskType === 'reels-doomscroll') {
        return `Facebook Reels${payload?.durationMinutes ? ` · ${payload.durationMinutes} min` : ''}`;
    }
    if (taskType === 'instagram-reels-doomscroll') {
        return `Instagram Reels${payload?.durationMinutes ? ` · ${payload.durationMinutes} min` : ''}`;
    }
    if (taskType === 'warmup') return `Warm-up${Array.isArray(payload?.apps) ? ` · ${payload.apps.map((app) => ({ tiktok: 'TikTok', instagram: 'IG', facebook: 'FB' } as Record<string, string>)[app] ?? app).join('→')}` : ''}${payload?.account ? ` · ${payload.account}` : ''}${payload?.durationMinutes ? ` · ${payload.durationMinutes} min` : ''}`;
    if (taskType === 'doomscroll') {
        const details = payload?.durationMinutes ? ` · ${payload.durationMinutes} min` : '';
        return `Doomscroll${details}`;
    }
    const destination = payload?.destination === 'publish' ? 'Post publicly' : 'Save to drafts';
    return payload?.account ? `${destination} · ${payload.account}` : destination;
}

function timingDescription(timing: DeviceSchedule['timing']): string {
    if (timing.kind === 'once') return `Once · ${formatDate(timing.runAt ?? null)}`;
    if (timing.kind === 'daily') return `Daily · ${timing.localTime ?? '—'} · ${timing.timezone ?? 'local time'}`;
    if (timing.kind === 'weekly') {
        const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const days = timing.weekdays?.map((day) => names[day] ?? String(day)).join(', ') || 'no days';
        return `Weekly ${days} · ${timing.localTime ?? '—'} · ${timing.timezone ?? 'local time'}`;
    }
    return 'Run immediately';
}

function renderDeviceSchedules(schedules: DeviceSchedule[]): void {
    if (!schedules.length) {
        elements.deviceSchedules.className = 'task-list empty-state';
        elements.deviceSchedules.textContent = 'No schedules for this device.';
        return;
    }
    elements.deviceSchedules.className = 'task-list';
    elements.deviceSchedules.replaceChildren(...schedules.map((schedule) => {
        const row = document.createElement('article');
        row.className = 'task-row';
        const copy = document.createElement('div');
        const title = document.createElement('h3');
        title.textContent = taskTitle(schedule.taskType, schedule.payload);
        const meta = document.createElement('p');
        meta.textContent = `${timingDescription(schedule.timing)} · next ${formatDate(schedule.nextRunAt)}`;
        copy.append(title, meta);
        const state = document.createElement('span');
        state.className = `status ${schedule.status}`;
        state.textContent = schedule.status;
        const actions = document.createElement('div');
        actions.className = 'inline-actions';
        if (schedule.status === 'active') actions.append(taskActionButton('Pause', async () => {
            await jsonRequest(`/api/schedules/${schedule.id}/pause`, { method: 'POST' });
        }));
        if (schedule.status === 'paused') actions.append(taskActionButton('Resume', async () => {
            await jsonRequest(`/api/schedules/${schedule.id}/resume`, { method: 'POST' });
        }));
        if (schedule.status !== 'cancelled' && schedule.status !== 'completed') {
            actions.append(taskActionButton('Cancel', async () => {
                await jsonRequest(`/api/schedules/${schedule.id}/cancel`, { method: 'POST' });
            }));
        }
        row.append(copy, state, actions);
        return row;
    }));
}

function renderDeviceExecutions(executions: DeviceExecution[]): void {
    if (!executions.length) {
        elements.deviceExecutions.className = 'task-list empty-state';
        elements.deviceExecutions.textContent = 'No task runs for this device yet.';
        return;
    }
    elements.deviceExecutions.className = 'task-list';
    elements.deviceExecutions.replaceChildren(...executions.map((execution) => {
        const row = document.createElement('article');
        row.className = 'task-row';
        const copy = document.createElement('div');
        const title = document.createElement('h3');
        title.textContent = execution.taskType === 'post' ? 'Post'
            : execution.taskType === 'warmup' ? 'Warm-up'
            : execution.taskType === 'reels-doomscroll' ? 'Facebook Reels'
                : execution.taskType === 'instagram-reels-doomscroll' ? 'Instagram Reels' : 'Doomscroll';
        const meta = document.createElement('p');
        meta.textContent = `${formatDate(execution.scheduledFor)}${execution.error ? ` · ${execution.error}` : ''}`;
        copy.append(title, meta);
        const state = document.createElement('span');
        state.className = `status ${execution.status}`;
        state.textContent = execution.status;
        const actions = document.createElement('div');
        actions.className = 'inline-actions';
        if (execution.status === 'queued' || (execution.status === 'running' && execution.taskType !== 'post')) {
            actions.append(taskActionButton(execution.status === 'queued' ? 'Cancel' : 'Stop', async () => {
                await jsonRequest(`/api/executions/${execution.id}/stop`, { method: 'POST' });
            }));
        }
        if (execution.status === 'failed' || execution.status === 'stopped') {
            actions.append(taskActionButton('Retry', async () => {
                if (execution.taskType === 'post'
                    && !window.confirm('The post may already have reached TikTok. Retry only after checking the device.')) return;
                await jsonRequest(`/api/executions/${execution.id}/retry`, { method: 'POST' });
            }));
        }
        row.append(copy, state, actions);
        return row;
    }));
}

async function loadDeviceTasks(): Promise<void> {
    try {
        const query = `deviceUdid=${encodeURIComponent(udid)}`;
        const [scheduleData, executionData] = await Promise.all([
            jsonRequest<{ schedules: DeviceSchedule[] }>(`/api/schedules?${query}`),
            jsonRequest<{ executions: DeviceExecution[] }>(`/api/executions?${query}`),
        ]);
        renderDeviceSchedules(scheduleData.schedules);
        renderDeviceExecutions(executionData.executions);
    } catch (error) {
        const message = errorMessage(error);
        elements.deviceSchedules.className = 'task-list empty-state';
        elements.deviceSchedules.textContent = message;
        elements.deviceExecutions.className = 'task-list empty-state';
        elements.deviceExecutions.textContent = message;
    }
}

elements.openPost.addEventListener('click', () => elements.postDialog.showModal());
elements.closePost.addEventListener('click', () => elements.postDialog.close());
elements.cancelPost.addEventListener('click', () => elements.postDialog.close());
elements.media.addEventListener('change', () => {
    orderedMedia = Array.from(elements.media.files ?? []);
    renderMedia();
});
elements.postForm.addEventListener('change', (event) => {
    if ((event.target as HTMLInputElement).name === 'destination') updateDestination();
});
elements.postForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const destination = selectedDestination();
    if (orderedMedia.length === 0) { elements.postResult.textContent = 'Choose media first.'; return; }
    if (orderedMedia.length > 3) { elements.postResult.textContent = 'Choose no more than three slideshow images.'; return; }
    const videos = orderedMedia.filter(({ type }) => type.startsWith('video/'));
    const images = orderedMedia.filter(({ type }) => type.startsWith('image/'));
    if (!((videos.length === 1 && orderedMedia.length === 1) || images.length === orderedMedia.length)) {
        elements.postResult.textContent = 'Choose exactly one video, or only slideshow images.'; return;
    }
    if (destination === 'publish' && !elements.confirmPublish.checked) {
        elements.postResult.textContent = 'Confirm public publishing before continuing.'; return;
    }
    const form = new FormData();
    for (const file of orderedMedia) form.append('media', file, file.name);
    form.append('destination', destination);
    form.append('musicUrl', elements.musicUrl.value);
    form.append('caption', elements.caption.value);
    form.append('account', elements.postAccount.value);
    try {
        form.append('timing', JSON.stringify(postTiming()));
    } catch (error) {
        elements.postResult.textContent = errorMessage(error); return;
    }
    form.append('runWindowMinutes', elements.postRunWindow.value);
    form.append('recurringPublishConfirmed', String(destination !== 'publish' || elements.confirmPublish.checked));
    elements.submitPost.disabled = true;
    elements.postResult.textContent = 'Uploading media to the automation server…';
    try {
        const result = await jsonRequest<{ status: string }>(`/api/devices/${encodeURIComponent(udid)}/posts`, { method: 'POST', body: form });
        window.clearTimeout(postPoll);
        if (result.status === 'running') {
            await pollPost();
        } else {
            elements.submitPost.disabled = false;
            elements.postResult.textContent = 'Post automation scheduled. Follow its status and live output in the Automation log.';
        }
        void loadDeviceTasks();
    } catch (error) {
        elements.postResult.textContent = errorMessage(error);
        elements.submitPost.disabled = false;
    }
});

elements.accountsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    elements.accountsResult.textContent = 'Saving…';
    try {
        const result = await jsonRequest<{ accounts: string[] }>(`/api/devices/${encodeURIComponent(udid)}/accounts`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accounts: elements.deviceAccounts.value.split(',') }),
        });
        const previousDoomscroll = (document.querySelector<HTMLSelectElement>('#doomscroll-account'))?.value ?? '';
        elements.postAccount.replaceChildren(new Option('Choose an account…', '', false, true));
        elements.postAccount.options[0]!.disabled = true;
        const doomscrollAccount = element<HTMLSelectElement>('#doomscroll-account');
        doomscrollAccount.replaceChildren(new Option("Don't switch", ''));
        for (const account of result.accounts) {
            elements.postAccount.add(new Option(account, account));
            doomscrollAccount.add(new Option(account, account));
        }
        if (result.accounts.includes(previousDoomscroll)) doomscrollAccount.value = previousDoomscroll;
        // The server drops the niches of removed accounts; mirror that here.
        for (const handle of Object.keys(niches)) if (!result.accounts.includes(handle)) delete niches[handle];
        nicheAccounts = result.accounts;
        renderNicheAccounts();
        elements.deviceAccounts.value = result.accounts.join(', ');
        elements.accountsResult.textContent = result.accounts.length ? 'Accounts saved.' : 'Account switching is optional.';
    } catch (error) {
        elements.accountsResult.textContent = errorMessage(error);
    }
});

interface Niche { description: string; keywords: string[]; avoid: string[]; persona?: string }

function readNiches(): Record<string, Niche> {
    try {
        const parsed = JSON.parse(document.querySelector('#tiktok-niches')?.textContent ?? '{}') as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Niche> : {};
    } catch {
        return {};
    }
}

const niches = readNiches();
let nicheAccounts = elements.deviceAccounts.value.split(',').map((value) => value.trim()).filter(Boolean);

function showNiche(): void {
    const niche = niches[elements.nicheAccount.value];
    elements.nicheDescription.value = niche?.description ?? '';
    elements.nicheKeywords.value = niche?.keywords.join(', ') ?? '';
    elements.nicheAvoid.value = niche?.avoid.join(', ') ?? '';
    elements.nichePersona.value = niche?.persona ?? '';
    elements.nichesResult.textContent = '';
}

function renderNicheAccounts(): void {
    const previous = elements.nicheAccount.value;
    elements.nicheAccount.replaceChildren(...nicheAccounts.map((account) =>
        new Option(niches[account] ? account : `${account} (no niche)`, account)));
    if (nicheAccounts.includes(previous)) elements.nicheAccount.value = previous;
    const disabled = nicheAccounts.length === 0;
    for (const control of [elements.nicheAccount, elements.nicheDescription, elements.nicheKeywords, elements.nicheAvoid, elements.nichePersona, elements.nicheClear]) {
        control.disabled = disabled;
    }
    showNiche();
    if (disabled) elements.nichesResult.textContent = 'Add TikTok accounts first (Accounts button).';
}

async function saveNiche(niche: Niche | null): Promise<void> {
    const account = elements.nicheAccount.value;
    if (!account) return;
    elements.nichesResult.textContent = 'Saving…';
    try {
        const result = await jsonRequest<{ account: string; niche: Niche | null }>(`/api/devices/${encodeURIComponent(udid)}/tiktok/niches`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ account, niche }),
        });
        if (result.niche) niches[account] = result.niche;
        else delete niches[account];
        renderNicheAccounts();
        elements.nichesResult.textContent = result.niche ? 'Niche saved.' : 'Niche cleared.';
    } catch (error) {
        elements.nichesResult.textContent = errorMessage(error);
    }
}

const commaList = (value: string): string[] => value.split(',').map((entry) => entry.trim()).filter(Boolean);

elements.nicheAccount.addEventListener('change', showNiche);
elements.nichesForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveNiche({
        description: elements.nicheDescription.value.trim(),
        keywords: commaList(elements.nicheKeywords.value),
        avoid: commaList(elements.nicheAvoid.value),
        ...(elements.nichePersona.value.trim() ? { persona: elements.nichePersona.value.trim() } : {}),
    });
});
elements.nicheClear.addEventListener('click', () => void saveNiche(null));
elements.openNiches.addEventListener('click', () => {
    renderNicheAccounts();
    elements.nichesDialog.showModal();
});
elements.closeNiches.addEventListener('click', () => elements.nichesDialog.close());

interface CalPoint { name: string; label: string; default: Point; current: Point; overridden: boolean }

const cal = {
    screen: undefined as { width: number; height: number } | undefined,
    points: [] as CalPoint[],
    overrides: {} as Record<string, { x: number; y: number }>,
    armed: undefined as string | undefined,
};

function calValue(name: string): { x: number; y: number } {
    const point = cal.points.find((entry) => entry.name === name)!;
    return cal.overrides[name] ?? point.default;
}

function renderCalPoints(): void {
    elements.calPoints.replaceChildren(...cal.points.map((point) => {
        const value = calValue(point.name);
        const overridden = point.name in cal.overrides;
        const li = document.createElement('li');
        li.className = `cal-point${overridden ? ' overridden' : ''}${cal.armed === point.name ? ' armed' : ''}`;
        const pick = document.createElement('button');
        pick.type = 'button'; pick.className = 'cal-pick';
        pick.textContent = cal.armed === point.name ? `${point.label} — click the screen` : point.label;
        pick.addEventListener('click', () => { cal.armed = cal.armed === point.name ? undefined : point.name; renderCal(); });
        const xy = document.createElement('span');
        xy.className = 'cal-xy'; xy.textContent = `${value.x}, ${value.y}`;
        const reset = document.createElement('button');
        reset.type = 'button'; reset.className = 'cal-reset'; reset.title = 'Reset to profile'; reset.textContent = '↺';
        reset.addEventListener('click', () => { delete cal.overrides[point.name]; renderCal(); });
        li.append(pick, xy, reset);
        return li;
    }));
}

function renderCalMarkers(): void {
    if (!cal.screen) return;
    elements.calMarkers.replaceChildren(...cal.points.map((point) => {
        const value = calValue(point.name);
        const marker = document.createElement('span');
        marker.className = `m${point.name in cal.overrides ? ' overridden' : ''}${cal.armed === point.name ? ' armed' : ''}`;
        marker.style.left = `${(value.x / cal.screen!.width) * 100}%`;
        marker.style.top = `${(value.y / cal.screen!.height) * 100}%`;
        marker.title = point.label;
        return marker;
    }));
}

function renderCal(): void {
    renderCalPoints();
    renderCalMarkers();
}

async function openCalibrate(): Promise<void> {
    elements.calStatus.textContent = 'Loading…';
    elements.calibrateDialog.showModal();
    try {
        const data = await jsonRequest<{ profile: string; screenSize: { width: number; height: number }; points: CalPoint[] }>(
            `/api/devices/${encodeURIComponent(udid)}/coordinates`,
        );
        cal.screen = data.screenSize;
        cal.points = data.points;
        cal.overrides = {};
        for (const point of data.points) if (point.overridden) cal.overrides[point.name] = point.current;
        cal.armed = undefined;
        elements.calProfile.textContent = data.profile;
        // Being removed in a later step: it just shows the last frame (use
        // "Take new frame" on the page first for a current one).
        elements.calScreen.src = `/api/devices/${encodeURIComponent(udid)}/last-frame?t=${Date.now()}`;
        elements.calStatus.textContent = '';
        renderCal();
    } catch (error) {
        elements.calStatus.textContent = errorMessage(error);
    }
}

function closeCalibrate(): void {
    elements.calScreen.src = '';
    elements.calibrateDialog.close();
}

elements.openCalibrate.addEventListener('click', () => void openCalibrate());
elements.closeCalibrate.addEventListener('click', closeCalibrate);
elements.calCancel.addEventListener('click', closeCalibrate);

elements.openTasks.addEventListener('click', () => {
    void loadDeviceTasks();
    elements.tasksDialog.showModal();
});
elements.closeTasks.addEventListener('click', () => elements.tasksDialog.close());
elements.openAccounts.addEventListener('click', () => elements.accountsDialog.showModal());
elements.closeAccounts.addEventListener('click', () => elements.accountsDialog.close());
elements.openPasscode.addEventListener('click', () => {
    elements.passcodeResult.textContent = '';
    elements.passcodeDialog.showModal();
});
elements.closePasscode.addEventListener('click', () => elements.passcodeDialog.close());
elements.openRemove.addEventListener('click', () => {
    elements.removeResult.textContent = '';
    elements.removeDialog.showModal();
});
elements.closeRemove.addEventListener('click', () => elements.removeDialog.close());
elements.calResetAll.addEventListener('click', () => {
    if (!confirm('Reset all touch points to the profile defaults?')) return;
    cal.overrides = {}; cal.armed = undefined; renderCal();
});
function calPointFromEvent(event: PointerEvent | MouseEvent): Point {
    const rect = elements.calScreen.getBoundingClientRect();
    return {
        x: Math.round((event.clientX - rect.left) * cal.screen!.width / rect.width),
        y: Math.round((event.clientY - rect.top) * cal.screen!.height / rect.height),
    };
}

elements.calScreen.addEventListener('click', (event) => {
    if (!cal.armed || !cal.screen) return;
    cal.overrides[cal.armed] = calPointFromEvent(event);
    cal.armed = undefined;
    renderCal();
});
elements.calSave.addEventListener('click', async () => {
    elements.calSave.disabled = true;
    elements.calStatus.textContent = 'Saving…';
    try {
        await jsonRequest(`/api/devices/${encodeURIComponent(udid)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ coordinates: cal.overrides }),
        });
        const count = Object.keys(cal.overrides).length;
        elements.calStatus.textContent = count ? `Saved ${count} override${count === 1 ? '' : 's'}.` : 'Cleared all overrides.';
        for (const point of cal.points) point.overridden = point.name in cal.overrides;
        renderCal();
    } catch (error) {
        elements.calStatus.textContent = errorMessage(error);
    } finally {
        elements.calSave.disabled = false;
    }
});

async function patchPasscode(passcode: string, pending: string, done: string): Promise<void> {
    elements.passcodeResult.textContent = pending;
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(udid)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ passcode }),
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({})) as { error?: string };
            throw new Error(data.error ?? `Request failed (${response.status})`);
        }
        const data = await response.json() as { hasPasscode?: boolean };
        elements.passcodeState.textContent = data.hasPasscode ? '· set' : '· not set';
        elements.devicePasscode.value = '';
        elements.passcodeResult.textContent = done;
    } catch (error) {
        elements.passcodeResult.textContent = errorMessage(error);
    }
}

elements.passcodeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = elements.devicePasscode.value.trim();
    if (!/^\d{4,}$/.test(value)) {
        elements.passcodeResult.textContent = 'Enter at least four digits.';
        return;
    }
    void patchPasscode(value, 'Saving…', 'Passcode saved.');
});

elements.passcodeClear.addEventListener('click', () => {
    if (!confirm('Clear this device’s passcode? Automation will not be able to unlock a locked phone.')) return;
    void patchPasscode('', 'Clearing…', 'Passcode cleared.');
});

elements.openPorts.addEventListener('click', () => {
    elements.portsResult.textContent = '';
    elements.portsDialog.showModal();
});
elements.closePorts.addEventListener('click', () => elements.portsDialog.close());

// Same range the server draws from for new phones; the server still rejects a clash.
elements.portsRandom.addEventListener('click', () => {
    const wda = 20000 + Math.floor(Math.random() * 11999);
    elements.wdaRemotePort.value = String(wda);
    elements.mjpegRemotePort.value = String(wda + 1);
    elements.portsResult.textContent = 'Not saved yet.';
});

elements.portsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const wdaRemotePort = Number(elements.wdaRemotePort.value);
    const mjpegRemotePort = Number(elements.mjpegRemotePort.value);
    if (![wdaRemotePort, mjpegRemotePort].every((port) => Number.isInteger(port) && port >= 1024 && port <= 65535)) {
        elements.portsResult.textContent = 'Ports must be whole numbers from 1024 to 65535.';
        return;
    }
    if (wdaRemotePort === mjpegRemotePort) {
        elements.portsResult.textContent = 'The two ports must differ.';
        return;
    }
    elements.portsResult.textContent = 'Saving…';
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(udid)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ wdaRemotePort, mjpegRemotePort }),
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({})) as { error?: string };
            throw new Error(data.error ?? `Request failed (${response.status})`);
        }
        elements.portsResult.textContent = 'Saved. WDA restarts on the new ports in a few seconds.';
    } catch (error) {
        elements.portsResult.textContent = errorMessage(error);
    }
});

elements.removeDevice.addEventListener('click', async () => {
    elements.removeDevice.disabled = true;
    elements.removeResult.textContent = 'Removing…';
    try {
        const response = await fetch(`/api/devices/${encodeURIComponent(udid)}`, { method: 'DELETE' });
        if (!response.ok) {
            const data = await response.json().catch(() => ({})) as { error?: string };
            throw new Error(data.error ?? `Request failed (${response.status})`);
        }
        location.href = '/';
    } catch (error) {
        elements.removeDevice.disabled = false;
        elements.removeResult.textContent = errorMessage(error);
    }
});

updateDestination();
updateDoomscrollSchedule();
updatePostSchedule();
setInterval(() => { if (elements.tasksDialog.open) void loadDeviceTasks(); }, 5_000);

const loadedSummary = document.querySelector<HTMLElement>('#device-summary[data-screen-width]');
if (loadedSummary) useDeviceSummary(loadedSummary);
