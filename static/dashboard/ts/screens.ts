// The Screens page: review the bench screens (docs/bench-screens.md).
// The list on the left, one screen on the right at its real size in points
// (1 point = 1 CSS pixel), with its buttons drawn as boxes that can be
// dragged and resized, and the labels as a form.

export {};

type Box = [number, number, number, number];

interface Control { box: Box; on?: boolean }

interface Expect {
    isAd?: boolean; shop?: boolean; noControls?: boolean; progress?: number; decision?: string;
    reelId?: string; translated?: boolean; handle?: string; following?: boolean; keyboard?: string;
}

interface Screen {
    id: string;
    app: 'tiktok' | 'instagram' | 'facebook';
    device: string;
    screen: string;
    image: string;
    size: { width: number; height: number };
    offlineOnly?: true;
    controls: Record<string, Control>;
    expect: Expect;
    next?: Record<string, string>;
    source: { fixture: string } | { run: string; video: number; file?: string } | { file: string };
    note?: string;
    verified?: { by: string; at: string };
    replay: boolean;
}

interface ListResponse {
    devices: Record<string, { label: string; width: number; height: number; scale: number }>;
    decisions: string[];
    gestures: string[];
    knownScreens: string[];
    screens: Screen[];
}

interface Draft {
    screen: string;
    controls: Array<{ name: string; box: Box; on?: boolean }>;
    expect: Expect;
    next: Array<{ action: string; target: string }>;
    note: string;
    /** "Computer test only": never shown on the phone in replay mode. */
    offlineOnly: boolean;
}

const APP_LABELS: Record<string, string> = { tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' };

/** Plain names for the buttons, shown next to their code names. */
const CONTROL_HINTS: Record<string, string> = {
    like: 'Like (heart)', comment: 'Comments', save: 'Save (bookmark)', share: 'Share', follow: 'Follow',
    profile: 'Creator name (opens the profile)', switcher: 'Account switcher ▼', genericAds: '"Sélectionner" under Pubs génériques',
    textBox: 'Empty comment box', send: 'Send button', video1: 'First video', video2: 'Second video', video3: 'Third video',
};

const GESTURE_LABELS: Record<string, string> = { swipeUp: 'Swipe up', swipeDown: 'Swipe down', doubleTap: 'Double tap', back: 'Back' };

const DECISION_LABELS: Record<string, string> = {
    watch: 'Watch it', 'skip-ad': 'Skip it: it is an ad', 'skip-shop': 'Skip it: shop post', 'skip-card': 'Skip it: not a video',
    'skip-foreign': 'Skip it: translated caption', 'tap-past': 'Tap through it (one-time prompt)',
};

const YES_NO_FIELDS: Array<[keyof Expect, string, string]> = [
    ['isAd', 'Is it an ad?', 'A "Sponsored" / "Publicité" label is on screen.'],
    ['shop', 'Is it a shop post?', 'The caption mentions TikTok Shop or paid commission.'],
    ['noControls', 'Is the like button column missing?', 'Yes when there is no like / comment column on the right.'],
    ['translated', 'Is the caption translated?', 'Facebook shows "Afficher l\'original".'],
    ['following', 'Already following this creator?', 'On a creator\'s profile: "Message" shows instead of Follow.'],
];

const TEXT_FIELDS: Array<[keyof Expect, string, string]> = [
    ['reelId', 'Reel name', 'Instagram\'s "Reel de <account>".'],
    ['handle', 'Account handle', 'The @handle on a profile screen.'],
    ['keyboard', 'Keyboard', '"closed", "unknown", or layout/layer, e.g. iphone828-fr-azerty-light/lower.'],
];

const listElement = document.querySelector<HTMLElement>('#screens-list')!;
const countElement = document.querySelector<HTMLElement>('#screens-count')!;
const detailElement = document.querySelector<HTMLElement>('#screen-detail')!;
const filterApp = document.querySelector<HTMLSelectElement>('#filter-app')!;
const filterScreen = document.querySelector<HTMLSelectElement>('#filter-screen')!;
const filterStatus = document.querySelector<HTMLSelectElement>('#filter-status')!;
const refreshButton = document.querySelector<HTMLButtonElement>('#refresh-screens')!;

let data: ListResponse | undefined;
let currentId: string | undefined;
let draft: Draft | undefined;
let dirty = false;
let selectedControl: number | undefined;

class RequestError extends Error {
    constructor(message: string, readonly problems: string[] = []) { super(message); }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
    const response = await fetch(url, options);
    const text = await response.text();
    const body = (text ? JSON.parse(text) : {}) as T & { error?: string; problems?: string[] };
    if (!response.ok) throw new RequestError(body.error ?? `Request failed (${response.status})`, body.problems ?? []);
    return body;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children);
    return node;
}

const screenSize = () => {
    const device = data && currentScreen() ? data.devices[currentScreen()!.device] : undefined;
    return { width: device?.width ?? 414, height: device?.height ?? 896 };
};

const currentScreen = () => data?.screens.find((screen) => screen.id === currentId);

/** The image is exactly the phone's screen in pixels (the only size replay mode can show). */
const fitsPhone = (screen: Screen) => {
    const device = data?.devices[screen.device];
    return Boolean(device) && screen.size.width === device!.width * device!.scale && screen.size.height === device!.height * device!.scale;
};
const half = (value: number) => Math.round(value * 2) / 2;

// ---- the list -------------------------------------------------------------

function filtered(): Screen[] {
    return (data?.screens ?? []).filter((screen) =>
        (!filterApp.value || screen.app === filterApp.value)
        && (!filterScreen.value || screen.screen === filterScreen.value)
        && (!filterStatus.value || (filterStatus.value === 'verified') === Boolean(screen.verified)));
}

function renderFilters(): void {
    const kinds = [...new Set((data?.screens ?? []).map((screen) => screen.screen))].sort();
    const chosen = filterScreen.value;
    filterScreen.replaceChildren(element('option', { value: '', textContent: 'All kinds' }), ...kinds.map((kind) => element('option', { value: kind, textContent: kind })));
    filterScreen.value = kinds.includes(chosen) ? chosen : '';
}

function statusChip(screen: Screen): HTMLElement {
    return screen.verified
        ? element('span', { className: 'screen-chip verified', textContent: 'Confirmed' })
        : element('span', { className: 'screen-chip unverified', textContent: 'Not checked yet' });
}

function renderList(): void {
    const items = filtered();
    const all = data?.screens ?? [];
    const confirmed = all.filter((screen) => screen.verified).length;
    countElement.textContent = `${items.length} shown · ${all.length} in total · ${confirmed} confirmed`;
    if (!items.length) {
        listElement.className = 'screens-list empty-state';
        listElement.replaceChildren(element('p', { textContent: all.length ? 'No screen matches these filters.' : 'No screens yet. Run npm run bench:seed to import the test screenshots.' }));
        return;
    }
    listElement.className = 'screens-list';
    listElement.replaceChildren(...items.map((screen) => {
        const thumb = element('img', { className: 'screen-thumb', src: `/api/bench-screens/${encodeURIComponent(screen.id)}/image`, alt: '', loading: 'lazy', draggable: false });
        const copy = element('span', { className: 'screen-item-copy' },
            element('strong', { textContent: screen.id }),
            element('span', { textContent: `${APP_LABELS[screen.app] ?? screen.app} · ${screen.screen}` }),
            element('span', { className: 'screen-item-chips' }, statusChip(screen),
                screen.offlineOnly ? element('span', { className: 'screen-chip warn', textContent: 'Computer test only', title: 'Never shown on the phone in Replay' }) : ''));
        const item = element('button', { type: 'button', className: `screen-item${screen.id === currentId ? ' active' : ''}` }, thumb, copy);
        item.addEventListener('click', () => select(screen.id));
        return item;
    }));
}

// ---- one screen -------------------------------------------------------------

function draftOf(screen: Screen): Draft {
    return {
        screen: screen.screen,
        controls: Object.entries(screen.controls).map(([name, control]) => ({ name, box: [...control.box] as Box, ...(control.on !== undefined ? { on: control.on } : {}) })),
        expect: { ...screen.expect },
        next: Object.entries(screen.next ?? {}).map(([action, target]) => ({ action, target })),
        note: screen.note ?? '',
        offlineOnly: Boolean(screen.offlineOnly),
    };
}

/** A problem the server can't see once the buttons are keyed by name: empty or repeated names. */
function draftProblem(value: Draft): string | undefined {
    const names = value.controls.map((control) => control.name.trim());
    if (names.some((name) => !name)) return 'Every button needs a name.';
    const repeated = names.find((name, index) => names.indexOf(name) !== index);
    return repeated ? `Two buttons are called ${repeated}. Give each button its own name.` : undefined;
}

/** The draft as the API's edit body. */
function editsOf(value: Draft) {
    const expect: Expect = {};
    for (const [key, field] of Object.entries(value.expect) as Array<[keyof Expect, Expect[keyof Expect]]>) {
        if (field !== undefined && field !== '') (expect as Record<string, unknown>)[key] = field;
    }
    return {
        screen: value.screen.trim(),
        controls: Object.fromEntries(value.controls.map((control) => [control.name.trim(), { box: control.box, ...(control.on !== undefined ? { on: control.on } : {}) }])),
        expect,
        next: Object.fromEntries(value.next.filter((link) => link.action && link.target).map((link) => [link.action, link.target])),
        note: value.note.trim() || null,
        offlineOnly: value.offlineOnly,
    };
}

function select(id: string): void {
    if (id === currentId) return;
    if (dirty && !window.confirm('You have changes that are not saved. Leave this screen without saving them?')) return;
    currentId = id;
    const screen = currentScreen();
    draft = screen ? draftOf(screen) : undefined;
    dirty = false;
    selectedControl = undefined;
    if (location.hash.slice(1) !== id) history.replaceState(null, '', `#${encodeURIComponent(id)}`);
    renderList();
    renderDetail();
}

function markDirty(): void {
    dirty = true;
    const note = detailElement.querySelector<HTMLElement>('.unsaved');
    if (note) note.hidden = false;
}

function sourceText(screen: Screen): string {
    if ('fixture' in screen.source) return `Test fixture ${screen.source.fixture}`;
    if (!('run' in screen.source)) return `File ${screen.source.file}`;
    return `Agent run ${screen.source.run}, video ${screen.source.video}${screen.source.file ? ` (${screen.source.file})` : ''}`;
}

function renderDetail(): void {
    const screen = currentScreen();
    if (!screen || !draft) {
        detailElement.replaceChildren(element('div', { className: 'empty-state' }, element('h2', { textContent: 'Pick a screen' }), element('p', { textContent: 'Choose a screenshot from the list to check its labels.' })));
        return;
    }
    const size = screenSize();
    const heading = element('div', { className: 'screen-detail-head' },
        element('div', {},
            element('span', { className: 'eyebrow', textContent: `${APP_LABELS[screen.app] ?? screen.app} · ${data?.devices[screen.device]?.label ?? screen.device}` }),
            element('h2', { textContent: screen.id })),
        element('div', { className: 'screen-chips' },
            statusChip(screen),
            screen.verified ? element('span', { className: 'screen-chip', textContent: `by ${screen.verified.by} on ${screen.verified.at}` }) : '',
            screen.offlineOnly
                ? element('span', {
                    className: 'screen-chip warn', textContent: 'Computer test only',
                    title: fitsPhone(screen)
                        ? 'Ticked by hand: the computer test uses it, Replay never shows it on the phone.'
                        : `The image is ${screen.size.width}×${screen.size.height} pixels, not the phone's own size, so the Farm Bench app can't show it 1:1. The computer test still uses it.`,
                })
                : element('span', { className: 'screen-chip', textContent: 'Can be shown on the phone' })));

    // The image at its real size in points, the boxes on top.
    const image = element('img', { className: 'stage-image', src: `/api/bench-screens/${encodeURIComponent(screen.id)}/image`, alt: `Screenshot ${screen.id}`, draggable: false });
    const layer = element('div', { className: 'stage-boxes' });
    const stage = element('div', { className: 'stage' }, image, layer);
    stage.style.width = `${size.width}px`;
    stage.style.height = `${size.height}px`;
    const showBoxes = element('input', { type: 'checkbox', checked: true });
    showBoxes.addEventListener('change', () => { layer.hidden = !showBoxes.checked; });
    const stageColumn = element('div', { className: 'stage-column' },
        stage,
        element('label', { className: 'stage-toggle' }, showBoxes, ' Show the boxes'),
        element('p', { className: 'stage-help', textContent: 'Drag a box to move it, drag its corners to resize it. Click a box, then use the arrow keys to nudge it by 1 point (Shift: 10).' }));

    const form = element('div', { className: 'screen-form' });
    detailElement.replaceChildren(heading, element('div', { className: 'screen-detail-body' }, stageColumn, form));
    renderBoxes(layer);
    renderForm(form, screen, layer);
}

function renderBoxes(layer: HTMLElement): void {
    if (!draft) return;
    layer.replaceChildren(...draft.controls.map((control, index) => {
        const box = element('div', { className: `control-box${index === selectedControl ? ' selected' : ''}${control.on ? ' on' : ''}`, tabIndex: 0 });
        place(box, control.box);
        box.append(element('span', { className: 'control-label', textContent: control.name || '(no name)' }));
        for (const corner of ['nw', 'ne', 'sw', 'se'] as const) box.append(element('span', { className: `control-handle ${corner}` }));
        box.addEventListener('pointerdown', (event) => startDrag(event, index, box, layer));
        box.addEventListener('keydown', (event) => nudge(event, index, box));
        box.addEventListener('focus', () => highlight(index, layer));
        return box;
    }));
}

function place(node: HTMLElement, [x, y, w, h]: Box): void {
    node.style.left = `${x}px`; node.style.top = `${y}px`; node.style.width = `${w}px`; node.style.height = `${h}px`;
}

function highlight(index: number, layer: HTMLElement): void {
    selectedControl = index;
    layer.querySelectorAll('.control-box').forEach((node, i) => node.classList.toggle('selected', i === index));
    detailElement.querySelectorAll('.control-row').forEach((node, i) => node.classList.toggle('selected', i === index));
}

/** Keeps a box inside the screen, at least 2 × 2 points, on half points. */
function clampBox([x, y, w, h]: Box): Box {
    const size = screenSize();
    const width = Math.min(Math.max(half(w), 2), size.width), height = Math.min(Math.max(half(h), 2), size.height);
    return [Math.min(Math.max(half(x), 0), size.width - width), Math.min(Math.max(half(y), 0), size.height - height), width, height];
}

function setBox(index: number, box: Box, node?: HTMLElement): void {
    if (!draft) return;
    draft.controls[index]!.box = clampBox(box);
    if (node) place(node, draft.controls[index]!.box);
    const row = detailElement.querySelectorAll<HTMLElement>('.control-row')[index];
    row?.querySelectorAll<HTMLInputElement>('input[data-part]').forEach((input) => { input.value = String(draft!.controls[index]!.box[Number(input.dataset.part)]); });
    markDirty();
}

function startDrag(event: PointerEvent, index: number, node: HTMLElement, layer: HTMLElement): void {
    if (!draft || event.button !== 0) return;
    event.preventDefault();
    node.focus();
    highlight(index, layer);
    const corner = (event.target as HTMLElement).classList.contains('control-handle')
        ? ['nw', 'ne', 'sw', 'se'].find((name) => (event.target as HTMLElement).classList.contains(name)) : undefined;
    const start = { x: event.clientX, y: event.clientY, box: [...draft.controls[index]!.box] as Box };
    node.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - start.x, dy = moveEvent.clientY - start.y;
        let [x, y, w, h] = start.box;
        if (!corner) { x += dx; y += dy; }
        else {
            if (corner.includes('w')) { x += dx; w -= dx; } else { w += dx; }
            if (corner.includes('n')) { y += dy; h -= dy; } else { h += dy; }
            if (w < 2) { if (corner.includes('w')) x -= 2 - w; w = 2; }
            if (h < 2) { if (corner.includes('n')) y -= 2 - h; h = 2; }
        }
        setBox(index, [x, y, w, h], node);
    };
    const end = () => {
        node.removeEventListener('pointermove', move);
        node.removeEventListener('pointerup', end);
        node.removeEventListener('pointercancel', end);
    };
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
}

function nudge(event: KeyboardEvent, index: number, node: HTMLElement): void {
    if (!draft) return;
    const step = event.shiftKey ? 10 : 1;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const delta = moves[event.key];
    if (!delta) return;
    event.preventDefault();
    const [x, y, w, h] = draft.controls[index]!.box;
    setBox(index, [x + delta[0], y + delta[1], w, h], node);
}

function field(label: string, help: string, control: HTMLElement): HTMLElement {
    return element('label', { className: 'screen-field' }, element('span', { textContent: label }), control, help ? element('small', { textContent: help }) : '');
}

function yesNo(value: boolean | undefined, onChange: (value: boolean | undefined) => void, labels: [string, string, string] = ['Not set', 'Yes', 'No']): HTMLSelectElement {
    const input = element('select', {},
        element('option', { value: '', textContent: labels[0] }), element('option', { value: 'true', textContent: labels[1] }), element('option', { value: 'false', textContent: labels[2] }));
    input.value = value === undefined ? '' : String(value);
    input.addEventListener('change', () => { onChange(input.value === '' ? undefined : input.value === 'true'); markDirty(); });
    return input;
}

function renderForm(form: HTMLElement, screen: Screen, layer: HTMLElement): void {
    if (!draft || !data) return;
    const current = draft;
    const rerender = () => { renderBoxes(layer); renderForm(form, screen, layer); };

    // Kind of screen
    const kinds = [...new Set([...data.knownScreens, ...data.screens.map((item) => item.screen)])].sort();
    const kindInput = element('input', { type: 'text', value: current.screen });
    kindInput.setAttribute('list', 'screen-kinds');
    kindInput.addEventListener('input', () => { current.screen = kindInput.value; markDirty(); });
    const kindList = element('datalist', { id: 'screen-kinds' }, ...kinds.map((kind) => element('option', { value: kind })));

    // Buttons
    const rows = current.controls.map((control, index) => {
        const name = element('input', { type: 'text', value: control.name, className: 'control-name', title: CONTROL_HINTS[control.name] ?? '' });
        name.setAttribute('list', 'control-names');
        name.addEventListener('input', () => {
            control.name = name.value;
            const label = layer.querySelectorAll<HTMLElement>('.control-label')[index];
            if (label) label.textContent = name.value || '(no name)';
            markDirty();
        });
        const state = yesNo(control.on, (value) => {
            if (value === undefined) delete control.on; else control.on = value;
            layer.querySelectorAll('.control-box')[index]?.classList.toggle('on', Boolean(value));
        }, ['No state', 'On', 'Off']);
        state.title = 'On means lit up: a red heart, a yellow bookmark.';
        const numbers = (['x', 'y', 'width', 'height'] as const).map((label, part) => {
            const input = element('input', { type: 'number', step: '0.5', value: String(control.box[part]), title: `${label} (points)` });
            input.dataset.part = String(part);
            input.addEventListener('change', () => {
                const box = [...control.box] as Box;
                box[part] = Number(input.value);
                setBox(index, box, layer.querySelectorAll<HTMLElement>('.control-box')[index]);
            });
            return input;
        });
        const remove = element('button', { type: 'button', className: 'icon-button', textContent: 'Remove' });
        remove.addEventListener('click', () => {
            current.controls.splice(index, 1);
            selectedControl = undefined;
            markDirty();
            rerender();
        });
        const row = element('div', { className: `control-row${index === selectedControl ? ' selected' : ''}` },
            element('div', { className: 'control-row-main' }, name, state, remove),
            element('div', { className: 'control-row-box' }, ...numbers.flatMap((input, part) => [element('span', { textContent: ['x', 'y', 'w', 'h'][part]! }), input])),
            CONTROL_HINTS[control.name] ? element('small', { textContent: CONTROL_HINTS[control.name]! }) : '');
        row.addEventListener('click', (event) => { if (!(event.target instanceof HTMLButtonElement)) highlight(index, layer); });
        return row;
    });
    const newName = element('input', { type: 'text', placeholder: 'Name, e.g. like' });
    newName.setAttribute('list', 'control-names');
    const add = element('button', { type: 'button', className: 'button secondary', textContent: 'Add a button' });
    add.addEventListener('click', () => {
        const name = newName.value.trim();
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) { window.alert('Give the button a name: letters and digits, starting with a letter (e.g. like, follow, video1).'); return; }
        if (current.controls.some((control) => control.name === name)) { window.alert(`There is already a button called ${name}.`); return; }
        const size = screenSize();
        current.controls.push({ name, box: clampBox([size.width / 2 - 20, size.height / 2 - 20, 40, 40]) });
        selectedControl = current.controls.length - 1;
        markDirty();
        rerender();
    });
    const controlNames = element('datalist', { id: 'control-names' }, ...Object.keys(CONTROL_HINTS).map((name) => element('option', { value: name, label: CONTROL_HINTS[name]! })));

    // What the farm should see
    const expect = current.expect;
    const decision = element('select', {}, element('option', { value: '', textContent: 'Not set (the model decides)' }),
        ...data.decisions.map((value) => element('option', { value, textContent: DECISION_LABELS[value] ?? value })));
    decision.value = expect.decision ?? '';
    decision.addEventListener('change', () => { expect.decision = decision.value || undefined; markDirty(); });
    const progress = element('input', { type: 'number', min: '0', max: '1', step: '0.001', value: expect.progress === undefined ? '' : String(expect.progress), placeholder: 'Not set' });
    progress.addEventListener('input', () => { expect.progress = progress.value === '' ? undefined : Number(progress.value); markDirty(); });
    const expectFields = [
        field('What should the farm do?', 'Only when the farm decides by itself, without asking the model.', decision),
        ...YES_NO_FIELDS.map(([key, label, help]) => field(label, help, yesNo(expect[key] as boolean | undefined, (value) => { (expect as Record<string, unknown>)[key] = value; }))),
        field('How much of the video has played?', 'From 0 (start) to 1 (end), read off the progress bar. Leave empty when there is no bar.', progress),
        ...TEXT_FIELDS.map(([key, label, help]) => {
            const input = element('input', { type: 'text', value: (expect[key] as string | undefined) ?? '', placeholder: 'Not set' });
            input.addEventListener('input', () => { (expect as Record<string, unknown>)[key] = input.value.trim() || undefined; markDirty(); });
            return field(label, help, input);
        }),
    ];

    // What happens next (replay mode)
    const actions = [...current.controls.map((control) => control.name).filter(Boolean), ...data.gestures];
    const targets = data.screens.map((item) => item.id).filter((id) => id !== screen.id);
    const nextRows = current.next.map((link, index) => {
        const action = element('select', {}, element('option', { value: '', textContent: 'Action…' }),
            ...[...new Set([...actions, link.action])].filter(Boolean).map((value) => element('option', { value, textContent: GESTURE_LABELS[value] ?? `Tap ${value}` })));
        action.value = link.action;
        action.addEventListener('change', () => { link.action = action.value; markDirty(); });
        const target = element('select', {}, element('option', { value: '', textContent: 'Screen…' }),
            ...[...new Set([...targets, link.target])].filter(Boolean).map((value) => element('option', { value, textContent: value })));
        target.value = link.target;
        target.addEventListener('change', () => { link.target = target.value; markDirty(); });
        const remove = element('button', { type: 'button', className: 'icon-button', textContent: 'Remove' });
        remove.addEventListener('click', () => { current.next.splice(index, 1); markDirty(); rerender(); });
        return element('div', { className: 'next-row' }, action, element('span', { textContent: '→' }), target, remove);
    });
    const addNext = element('button', { type: 'button', className: 'button secondary', textContent: 'Add a link' });
    addNext.addEventListener('click', () => { current.next.push({ action: '', target: '' }); markDirty(); rerender(); });

    // Computer test only (offlineOnly): locked on for an image that isn't phone size.
    const phoneSize = fitsPhone(screen);
    const offlineOnly = element('input', { type: 'checkbox', checked: phoneSize ? current.offlineOnly : true, disabled: !phoneSize });
    offlineOnly.addEventListener('change', () => { current.offlineOnly = offlineOnly.checked; markDirty(); });
    const offlineOnlyField = element('label', { className: 'stage-toggle' }, offlineOnly, ' Computer test only');
    const offlineOnlyHelp = element('p', {
        className: 'section-help',
        textContent: phoneSize
            ? 'Used by the computer test, never shown on the phone in Replay.'
            : `Used by the computer test, never shown on the phone in Replay. Always on here: the image is ${screen.size.width} × ${screen.size.height} pixels, not the phone's own size.`,
    });

    const note = element('textarea', { value: current.note, rows: 2, placeholder: 'Anything worth knowing about this screen' });
    note.addEventListener('input', () => { current.note = note.value; markDirty(); });

    // Save, Confirm, Reject
    const message = element('div', { className: 'screen-message', hidden: true });
    const showError = (error: unknown) => {
        message.hidden = false;
        message.className = 'screen-message error';
        const problems = error instanceof RequestError ? error.problems : [];
        message.replaceChildren(element('strong', { textContent: error instanceof Error ? error.message : String(error) }),
            ...(problems.length ? [element('ul', {}, ...problems.map((problem) => element('li', { textContent: problem })))] : []));
    };
    const showDone = (text: string) => { message.hidden = false; message.className = 'screen-message done'; message.textContent = text; };
    const busy = (on: boolean) => form.querySelectorAll<HTMLButtonElement>('.screen-actions button').forEach((button) => { button.disabled = on; });
    const url = `/api/bench-screens/${encodeURIComponent(screen.id)}`;
    const replace = (updated: Screen) => {
        if (!data) return;
        data.screens = data.screens.map((item) => item.id === updated.id ? updated : item);
        draft = draftOf(updated);
        dirty = false;
        renderFilters();
        renderList();
        renderDetail();
    };
    const save = element('button', { type: 'button', className: 'button secondary', textContent: 'Save changes' });
    save.addEventListener('click', async () => {
        const problem = draftProblem(current);
        if (problem) { showError(new Error(problem)); return; }
        busy(true);
        try {
            const updated = await request<Screen>(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(editsOf(current)) });
            replace(updated);
            showDoneAfterRender(updated.verified ? 'Saved.' : 'Saved. Press Confirm once everything is right.');
        } catch (error) { busy(false); showError(error); }
    });
    const confirmButton = element('button', { type: 'button', className: 'button primary', textContent: screen.verified && !dirty ? 'Confirm again' : 'Confirm' });
    confirmButton.title = 'Saves your changes and marks the screen as checked, so the tests use it.';
    confirmButton.addEventListener('click', async () => {
        const problem = draftProblem(current);
        if (problem) { showError(new Error(problem)); return; }
        busy(true);
        try {
            const updated = await request<Screen>(`${url}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ edits: editsOf(current) }) });
            replace(updated);
            showDoneAfterRender('Confirmed. The tests now use this screen.');
        } catch (error) { busy(false); showError(error); }
    });
    const reject = element('button', { type: 'button', className: 'button danger', textContent: 'Reject' });
    reject.title = 'Deletes this screen and its image.';
    reject.addEventListener('click', async () => {
        if (!window.confirm(`Delete ${screen.id} and its image for good? Use this for a screenshot that is wrong or not useful.`)) return;
        busy(true);
        try {
            await request(url, { method: 'DELETE' });
            if (!data) return;
            const index = filtered().findIndex((item) => item.id === screen.id);
            data.screens = data.screens.filter((item) => item.id !== screen.id);
            const following = filtered()[Math.min(index, filtered().length - 1)];
            currentId = undefined; draft = undefined; dirty = false;
            renderFilters();
            if (following) select(following.id); else { history.replaceState(null, '', location.pathname); renderList(); renderDetail(); }
        } catch (error) { busy(false); showError(error); }
    });
    const unsaved = element('span', { className: 'unsaved', textContent: 'Changes not saved yet', hidden: !dirty });

    form.replaceChildren(
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'Kind of screen' }),
            field('', 'feed = a normal video. Pick from the list or type a new name (lowercase, dashes).', kindInput), kindList),
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'Buttons on the screen' }),
            element('p', { className: 'section-help', textContent: `Each box must cover its button. Sizes are in points (this phone's screen is ${screenSize().width} × ${screenSize().height}).` }),
            ...(rows.length ? rows : [element('p', { className: 'section-help', textContent: 'No buttons on this screen yet.' })]),
            element('div', { className: 'add-row' }, newName, add), controlNames),
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'What the farm should see' }),
            element('p', { className: 'section-help', textContent: 'Leave a question on "Not set" when it does not apply to this screen.' }),
            element('div', { className: 'expect-grid' }, ...expectFields)),
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'What comes next on the phone' }),
            element('p', { className: 'section-help', textContent: 'For the replay on the phone: which screen to show after a tap or a swipe. Optional.' }),
            ...nextRows, addNext),
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'Where it is used' }), offlineOnlyField, offlineOnlyHelp),
        element('section', { className: 'screen-section' },
            element('h3', { textContent: 'Note' }), note,
            element('p', { className: 'section-help', textContent: `From: ${sourceText(screen)} · image ${screen.size.width} × ${screen.size.height} pixels` })),
        element('div', { className: 'screen-actions' }, save, confirmButton, reject, unsaved),
        message,
    );

    function showDoneAfterRender(text: string): void {
        const fresh = detailElement.querySelector<HTMLElement>('.screen-message');
        if (fresh) { fresh.hidden = false; fresh.className = 'screen-message done'; fresh.textContent = text; } else showDone(text);
    }
}

// ---- loading ----------------------------------------------------------------

async function load(): Promise<void> {
    try {
        data = await request<ListResponse>('/api/bench-screens');
    } catch (error) {
        listElement.className = 'screens-list empty-state';
        const problems = error instanceof RequestError ? error.problems : [];
        listElement.replaceChildren(element('p', { className: 'error', textContent: error instanceof Error ? error.message : String(error) }),
            ...(problems.length ? [element('ul', { className: 'error' }, ...problems.map((problem) => element('li', { textContent: problem })))] : []));
        return;
    }
    renderFilters();
    const wanted = decodeURIComponent(location.hash.slice(1));
    const keep = currentId && data.screens.some((screen) => screen.id === currentId) ? currentId : undefined;
    currentId = undefined;
    dirty = false;
    renderList();
    const target = keep ?? (data.screens.some((screen) => screen.id === wanted) ? wanted : undefined);
    if (target) select(target); else renderDetail();
}

for (const filter of [filterApp, filterScreen, filterStatus]) filter.addEventListener('change', renderList);
refreshButton.addEventListener('click', () => {
    if (dirty && !window.confirm('You have changes that are not saved. Reload anyway?')) return;
    dirty = false;
    void load();
});
window.addEventListener('beforeunload', (event) => { if (dirty) event.preventDefault(); });
void load();
