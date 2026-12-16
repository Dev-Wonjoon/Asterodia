import { readPreference } from './preferences.js'
import { translate, bindText, bindAttribute, localizeWidget, getLocale, translateError, translateMessage } from "./i18n.js"
import { matchShortcut, isComposing, isTextInput, shortcutKeys, shortcuts, formatShortcut, shortcutAria } from './shortcuts.js';
import { mountOutputControls } from './output-controls.js';
// Shared by the React desktop launcher and the mobile web page. The server owns
// immutable frame IDs; this UI sends crop coordinates and deleted IDs only.
const labels = { get pending() { return translate("editor.pending") }, get preparing() { return translate("editor.preparingFrames") }, get ready() { return translate("editor.readyToEdit") }, get running() { return translate("editor.converting") }, get verifying() { return translate("editor.checkingOutput") }, get publishing() { return translate("download.saving") }, get completed() { return translate("download.completed") }, get failed() { return translate("download.failed") }, get cancelled() { return translate("download.cancelled") }, get interrupted() { return translate("download.interrupted") }, get released() { return translate("editor.released") }, get stop_unconfirmed() { return translate("editor.appRestartRequired") } };
const active = value => ['pending', 'preparing', 'running', 'verifying', 'publishing'].includes(value);
const frameBatchSize = 96, imageBufferSize = 8;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.round(n)));
export function formatEditTime(seconds) {
    const ticks = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 100));
    const whole = Math.floor(ticks / 100);
    const pad = value => String(value).padStart(2, '0');
    return `${pad(Math.floor(whole / 3600))}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}.${pad(ticks % 100)}`;
}
export function keptFrames(count, deleted) { const removed = new Set(deleted); return Array.from({ length: count }, (_, n) => n).filter(n => !removed.has(n)); }
export function boundedCrop(crop, width, height) {
    const w = clamp(Number(crop.width) || 1, 1, width), h = clamp(Number(crop.height) || 1, 1, height);
    return { x: clamp(Number(crop.x) || 0, 0, width - w), y: clamp(Number(crop.y) || 0, 0, height - h), width: w, height: h };
}
// Ranges keep long selections proportional to edits, rather than total frames.
export class FrameRanges {
    constructor(values = []) {
        const ranges = values.map(value => typeof value === 'number' ? { first: value, last: value } : { ...value })
            .filter(r => Number.isSafeInteger(r.first) && Number.isSafeInteger(r.last) && r.first >= 0 && r.last >= r.first)
            .sort((a, b) => a.first - b.first);
        this.ranges = [];
        for (const r of ranges) {
            const last = this.ranges[this.ranges.length - 1];
            if (last && r.first <= last.last + 1)
                last.last = Math.max(last.last, r.last);
            else
                this.ranges.push({ ...r });
        }
    }
    get length() { return this.ranges.reduce((n, r) => n + r.last - r.first + 1, 0); }
    get size() { return this.length; }
    includes(n) { return this.ranges.some(r => r.first <= n && n <= r.last); }
    has(n) { return this.includes(n); }
    clear() { this.ranges = []; }
    add(n) { this.addRange(n, n); }
    addRange(first, last) {
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first)
            return;
        const merged = [];
        let range = { first, last };
        for (const r of this.ranges) {
            if (r.last < range.first - 1)
                merged.push(r);
            else if (range.last < r.first - 1) {
                merged.push(range);
                range = r;
            }
            else
                range = { first: Math.min(range.first, r.first), last: Math.max(range.last, r.last) };
        }
        merged.push(range);
        this.ranges = merged;
    }
    delete(n) { this.ranges = this.ranges.flatMap(r => n < r.first || n > r.last ? [r] : [...(n > r.first ? [{ first: r.first, last: n - 1 }] : []), ...(n < r.last ? [{ first: n + 1, last: r.last }] : [])]); }
    removeRange(first, last) { this.ranges = this.ranges.flatMap(r => last < r.first || first > r.last ? [r] : [...(first > r.first ? [{ first: r.first, last: first - 1 }] : []), ...(last < r.last ? [{ first: last + 1, last: r.last }] : [])]); }
    next(n, count) {
        for (const r of this.ranges) {
            if (r.first > n)
                break;
            if (r.last >= n)
                n = r.last + 1;
        }
        return n < count ? n : null;
    }
    toJSON() { return this.ranges; }
}
export function mountRangeControl(host, { label, count, values, change, format, seek, position }) {
    const doc = host.ownerDocument, root = doc.createElement('section');
    const readLabel = typeof label === 'function' ? label : () => label;
    root.className = 'sbe-trim-range';
    bindAttribute(root, 'aria-label', readLabel);
    const heading = doc.createElement('div');
    heading.className = 'sbe-range-heading';
    const title = doc.createElement('strong');
    bindText(title, readLabel);
    const value = doc.createElement('output');
    heading.append(title, value);
    root.append(heading);
    const track = doc.createElement('div');
    track.className = 'sbe-range-track';
    const selected = doc.createElement('div');
    selected.className = 'sbe-range-selection';
    const marker = doc.createElement('div');
    marker.className = 'sbe-range-marker';
    if (seek) {
        track.classList.add('is-seekable');
        marker.classList.add('is-playhead');
        marker.tabIndex = 0;
        marker.setAttribute('role', 'slider');
        marker.setAttribute('aria-orientation', 'horizontal');
        marker.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowDown ArrowRight ArrowUp Home End');
        bindAttribute(marker, 'aria-label', () => translate('editor.currentFrame'));
        marker.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault(); event.stopPropagation();
            const max = Math.max(0, count() - 1);
            const current = position?.() ?? 0;
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? max : current + (['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : -1);
            const n = clamp(next, 0, max);
            seek(n); update(n);
        });
    }
    track.append(selected, marker);
    root.append(track);
    const handles = {};
    let before = null;
    for (const side of ['start', 'end']) {
        const handle = doc.createElement('button');
        handle.type = 'button';
        handle.className = 'sbe-range-handle sbe-range-' + side;
        handle.setAttribute('role', 'slider');
        bindAttribute(handle, 'aria-label', () => readLabel() + ' ' + (side === 'start' ? translate("editor.start") : translate("download.finished")) + translate("editor.handle"));
        bindAttribute(handle, 'title', () => handle.getAttribute('aria-label') + translate("editor.oneStepHomeEndFirstLast"));
        handle.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowDown ArrowRight ArrowUp Home End');
        const grip = doc.createElement('span');
        bindText(grip, () => 'Ⅱ');
        grip.setAttribute('aria-hidden', 'true');
        handle.append(grip);
        track.append(handle);
        handles[side] = handle;
        function move(n, done = false) { const [start, end] = values(), max = count(); change(side === 'start' ? clamp(n, 0, end - 1) : start, side === 'end' ? clamp(n, start + 1, max) : end, side, done, before); update(); }
        handle.addEventListener('focus', () => {
            for (const [name, item] of Object.entries(handles)) item.style.zIndex = name === side ? '2' : '1';
        });
        handle.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))
                return;
            event.preventDefault();
            event.stopPropagation();
            before = [...values()];
            let n = values()[side === 'start' ? 0 : 1];
            n += ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : -1;
            if (event.key === 'Home')
                n = 0;
            if (event.key === 'End')
                n = count();
            move(n, true);
            before = null;
        });
    }
    function update(current = position?.() ?? null) {
        const max = Math.max(1, count()), [start, end] = values();
        selected.style.left = start / max * 100 + '%';
        selected.style.width = (end - start) / max * 100 + '%';
        for (const [side, n] of [['start', start], ['end', end]]) {
            const h = handles[side];
            h.style.left = n / max * 100 + '%';
            h.setAttribute('aria-valuemin', '0');
            h.setAttribute('aria-valuemax', String(max));
            h.setAttribute('aria-valuenow', String(n));
            h.setAttribute('aria-valuetext', format(n));
        }
        bindText(value, () => format(start) + ' – ' + format(end));
        marker.hidden = current === null;
        marker.style.left = (current || 0) / max * 100 + '%';
        if (seek) {
            marker.setAttribute('aria-valuemin', '0');
            marker.setAttribute('aria-valuemax', String(Math.max(0, max - 1)));
            marker.setAttribute('aria-valuenow', String(clamp(current || 0, 0, max - 1)));
            marker.setAttribute('aria-valuetext', format(current || 0));
        }
    }
    let drag = null;
    function seekAt(event) {
        const n = clamp((event.clientX - drag.left) / drag.width * count(), 0, Math.max(0, count() - 1));
        seek(n); update(n);
    }
    track.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        if (!event.target.closest('.sbe-range-handle')) {
            if (!seek) return;
            const rect = track.getBoundingClientRect();
            if (!rect.width) return;
            drag = { id: event.pointerId, seek: true, left: rect.left, width: rect.width };
            track.setPointerCapture(event.pointerId);
            marker.focus({ preventScroll: true });
            seekAt(event); event.preventDefault();
            return;
        }
        const rect = track.getBoundingClientRect(), [start, end] = values(), max = Math.max(1, count());
        const left = rect.left + start / max * rect.width, right = rect.left + end / max * rect.width;
        // At almost identical positions, drag left to grab start and right to grab end.
        const side = Math.abs(right - left) < 8 ? null : Math.abs(event.clientX - left) <= Math.abs(event.clientX - right) ? 'start' : 'end';
        before = [...values()];
        drag = { id: event.pointerId, x: event.clientX, side, start, end, width: rect.width };
        track.setPointerCapture(event.pointerId);
        if (side) handles[side].focus();
        event.preventDefault();
    });
    track.addEventListener('pointermove', event => {
        if (!drag || drag.id !== event.pointerId || !drag.width) return;
        if (drag.seek) { seekAt(event); return; }
        const dx = event.clientX - drag.x;
        if (!drag.side && Math.abs(dx) < 2) return;
        if (!drag.side) { drag.side = dx < 0 ? 'start' : 'end'; handles[drag.side].focus(); }
        const max = count(), n = (drag.side === 'start' ? drag.start : drag.end) + dx / drag.width * max;
        const [start, end] = values();
        change(drag.side === 'start' ? clamp(n, 0, end - 1) : start, drag.side === 'end' ? clamp(n, start + 1, max) : end, drag.side, false, before);
        update();
    });
    function finishDrag(event) {
        if (!drag || drag.id !== event.pointerId) return;
        const [start, end] = values();
        if (drag.side) change(start, end, drag.side, true, before);
        drag = null; before = null;
    }
    track.addEventListener('pointerup', finishDrag);
    track.addEventListener('pointercancel', finishDrag);
    track.addEventListener('lostpointercapture', finishDrag);
    host.append(root);
    update();
    return { root, update };
}
export function mountMediaEditor(host, options) {
    const { api, file, onClose } = options;
    const sourceAnimation = file?.nativeGIF || file?.nativeWebP || file?.kind === 'image' || ['gif', 'webp'].includes(file?.detectedFormat);
    const maxAutomaticVideoSeconds = 30;
    const suggestedRangeSeconds = 10;
    const doc = host.ownerDocument;
    const view = doc.defaultView;
    const previousFocus = doc.activeElement;
    let formatSelected = false, openedEditor = false, contentStarted = false;
    function node(tag, text, className) {
        const el = doc.createElement(tag);
        if (typeof text === 'function') bindText(el, text);
        else if (text !== undefined)
            bindText(el, () => text);
        if (className)
            el.className = className;
        return el;
    }
    function button(text, action, parent, className = '') { const el = node('button', text, className); el.type = 'button'; el.addEventListener('click', event => void action(event)); parent?.append(el); return el; }
    const dialog = node('dialog', undefined, 'sb-editor');
    bindAttribute(dialog, 'aria-label', () => translate("editor.launch"));
    host.append(dialog);
    const heading = node('header', undefined, 'sbe-heading');
    const title = node('h2', () => file?.title ? file.title + translate('editor.edit') : translate('editor.launch'));
    heading.append(title);
    const headingActions = node('div', undefined, 'sbe-heading-actions');
    heading.append(headingActions);
    const formatBadge = node('span', '', 'sbe-format-badge');
    bindAttribute(formatBadge, 'aria-label', () => translate('editor.format.current'));
    headingActions.append(formatBadge);
    const changeFormat = button(() => translate('editor.format.change'), () => {
        formatSelected = false;
        source?.pause();
        for (const media of dialog.querySelectorAll('audio,video')) media.pause();
        sync(); gifChoice.focus();
    }, headingActions);
    const shortcutToggle = button(() => (translate("editor.keyboardShortcuts")), () => showShortcuts(shortcutsPanel.hidden), headingActions, 'sbe-shortcut-toggle');
    const keyboardIcon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    keyboardIcon.setAttribute('viewBox', '0 0 24 24'); keyboardIcon.setAttribute('width', '18'); keyboardIcon.setAttribute('height', '18');
    keyboardIcon.setAttribute('fill', 'none'); keyboardIcon.setAttribute('stroke', 'currentColor'); keyboardIcon.setAttribute('stroke-width', '1.7'); keyboardIcon.setAttribute('aria-hidden', 'true');
    const keyboardPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    keyboardPath.setAttribute('d', 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM6 9h2m3 0h2m3 0h2M6 12h2m3 0h2m3 0h2M7 16h10');
    keyboardIcon.append(keyboardPath); shortcutToggle.prepend(keyboardIcon);
    const closeEditor = button(() => (translate("common.close")), () => dialog.close(), headingActions);
    bindAttribute(closeEditor, 'title', () => translate("editor.closeEditorEsc"));
    dialog.append(heading);
    const formatChooser = node('section', undefined, 'sbe-format-chooser');
    bindAttribute(formatChooser, 'aria-label', () => translate('editor.format.choose'));
    const formatSource = node('p', () => file?.title || '', 'sbe-format-source');
    formatChooser.append(node('h3', () => translate('editor.format.choose')),
        formatSource,
        node('p', () => translate('editor.format.help'), 'sbe-hint'));
    const choices = node('div', undefined, 'sbe-format-choices'); formatChooser.append(choices);
    const gifChoice = button(() => translate('editor.format.gif'), () => selectFormat('gif'), choices, 'sbe-format-choice');
    const webpChoice = button(() => translate('editor.format.webp'), () => selectFormat('webp'), choices, 'sbe-format-choice');
    const trimChoice = button(() => translate('editor.trimVideo'), () => selectFormat('trim'), formatChooser, 'sbe-format-trim');
    const returnToEditor = button(() => translate('editor.format.back'), () => { formatSelected = true; sync(); changeFormat.focus(); }, formatChooser);
    dialog.append(formatChooser);
    const shortcutsPanel = node('section', undefined, 'sbe-shortcuts');
    shortcutsPanel.id = 'sbe-shortcuts-' + crypto.randomUUID(); shortcutsPanel.hidden = true; shortcutsPanel.tabIndex = -1;
    shortcutsPanel.setAttribute('role', 'region'); bindAttribute(shortcutsPanel, 'aria-label', () => translate("editor.editingKeyboardShortcuts"));
    shortcutToggle.setAttribute('aria-controls', shortcutsPanel.id); shortcutToggle.setAttribute('aria-expanded', 'false');
    const shortcutHeading = node('div', undefined, 'sbe-shortcuts-heading');
    shortcutHeading.append(node('h3', () => (translate("editor.keyboardShortcuts"))));
    button(() => (translate("editor.closeKeyboardShortcuts")), () => showShortcuts(false), shortcutHeading);
    shortcutsPanel.append(shortcutHeading);
    const shortcutMode = node('p', '', 'sbe-hint'); shortcutsPanel.append(shortcutMode);
    const frameShortcuts = ['editor.previous', 'editor.next', 'editor.delete', 'editor.undo', 'editor.redo'].map(id => ({
        get label() { return translate(shortcuts.find(item => item.id === id).label); },
        get keys() { const keys = shortcutKeys(id); return keys ? formatShortcut(keys) + (keys.startsWith('Ctrl+') ? ' / ' + formatShortcut(keys.replace('Ctrl+', '⌘+')) : '') : translate("shortcuts.disabled"); },
        get aria() { return shortcutAria(shortcutKeys(id)); },
    }));
    function shortcutGroup(label, rows, hint) {
        const group = node('section', undefined, 'sbe-shortcut-group');
        group.append(node('h4', label));
        const list = node('dl');
        for (const row of rows) {
            const value = node('dd'); value.append(node('kbd', () => (row.keys)));
            list.append(node('dt', () => (row.label)), value);
        }
        group.append(list);
        if (hint) group.append(node('p', hint, 'sbe-hint'));
        shortcutsPanel.append(group);
        return group;
    }
    const frameShortcutGroup = shortcutGroup(() => (translate("editor.frameEditing")), [...frameShortcuts, { get label() { return translate("editor.selectFrameRange") }, get keys() { return translate("editor.shiftClick") } }, { get label() { return translate("editor.toggleIndividualSelection") }, get keys() { return translate("editor.ctrlClickClick") } }, { get label() { return translate("editor.selectConsecutiveFrames") }, get keys() { return translate("editor.drag") } }], () => (translate("editor.selectUsingFrameRowsOrCheckboxesCtrlShiftClick")));
    const rangeShortcutGroup = shortcutGroup(() => (translate("editor.rangeHandles")), [
        { get label() { return translate("editor.moveOneStepBack") }, keys: '← / ↓' },
        { get label() { return translate("editor.moveOneStepForward") }, keys: '→ / ↑' },
        { get label() { return translate("editor.moveToTheFirstOrLastAllowedValue") }, keys: 'Home / End' },
    ], () => (translate("editor.focusTheStartOrEndHandleFirstArrowKeys")));
    shortcutGroup(() => (translate("editor.general")), [
        { get label() { return translate('common.playPause') }, keys: 'Space' },
        ...['editor.start', 'editor.end', 'editor.export'].map(id => ({ get label() { return translate(shortcuts.find(item => item.id === id).label); }, get keys() { return shortcutKeys(id) || translate("shortcuts.disabled"); } })),
        { get label() { return translate("editor.moveToTheNextOrPreviousControl") }, keys: 'Tab / Shift+Tab' },
        { get label() { return translate("editor.closeShortcutsOrEditor") }, keys: 'Esc' },
    ], () => (translate("editor.whenShortcutsAreOpenEscClosesThemFirst")));
    dialog.append(shortcutsPanel);
    let shortcutScroll = 0;
    function showShortcuts(open) {
        if (open) shortcutScroll = mainPane.scrollTop;
        shortcutsPanel.hidden = !open;
        shortcutToggle.setAttribute('aria-expanded', String(open));
        if (open) { mainPane.scrollTop = 0; shortcutsPanel.focus({ preventScroll: true }); }
        else { mainPane.scrollTop = shortcutScroll; shortcutToggle.focus({ preventScroll: true }); }
    }
    function describeShortcut(control, index) {
        const shortcut = frameShortcuts[index];
        bindAttribute(control, 'title', () => `${shortcut.label} (${shortcut.keys})`);
        control.setAttribute('aria-keyshortcuts', shortcut.aria);
        if (index < 2) {
            control.classList.add('sbe-key-hint');
            bindAttribute(control, 'data-shortcut', () => shortcut.aria ? shortcut.keys : '');
        }
    }
    const message = node('p', '', 'sbe-message');
    message.setAttribute('role', 'status');
    dialog.append(message);
    const content = node('div', undefined, 'sbe-content');
    const tabs = node('div', undefined, 'sbe-tabs');
    tabs.setAttribute('role', 'tablist');
    bindAttribute(tabs, 'aria-label', () => translate('editor.tabs.label'));
    dialog.append(tabs);
    let currentTab = file ? 'edit' : 'drafts';
    const tabButtons = {}, panels = {}, tabScroll = {};
    const tabID = 'sbe-tabs-' + crypto.randomUUID();
    for (const name of ['edit', 'drafts', 'jobs']) {
        const tab = button(() => translate('editor.tabs.' + name), () => selectTab(name), tabs);
        tab.id = `${tabID}-${name}`;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-controls', `${tab.id}-panel`);
        const panel = node('section', undefined, 'sbe-tab-panel');
        panel.id = `${tab.id}-panel`;
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', tab.id);
        panel.tabIndex = 0;
        tabButtons[name] = tab; panels[name] = panel; content.append(panel);
        tab.addEventListener('keydown', event => {
            const names = ['edit', 'drafts', 'jobs'], index = names.indexOf(name);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 : event.key === 'ArrowRight' ? (index + 1) % 3 : event.key === 'ArrowLeft' ? (index + 2) % 3 : -1;
            if (next < 0) return;
            event.preventDefault(); event.stopPropagation();
            selectTab(names[next]); tabButtons[names[next]].focus({ preventScroll: true });
        });
    }
    const editorBody = node('div', undefined, 'sbe-body');
    const mainPane = node('div', undefined, 'sbe-main-pane');
    mainPane.append(shortcutsPanel, message, content);
    editorBody.append(mainPane); dialog.append(editorBody);
    function selectTab(name) {
        if (name !== currentTab) {
            tabScroll[currentTab] = mainPane.scrollTop;
            stopPlayback(); source?.pause(); stopFrameDrag();
            for (const media of dialog.querySelectorAll('audio,video')) media.pause();
            currentTab = name;
            sync(); mainPane.scrollTop = tabScroll[name] || 0;
        } else sync();
    }
    let dead = false, busy = false, session = null, selection = new FrameRanges(), current = 0, page = 0, anchor = null;
    let frameSelectionBase = new FrameRanges(), framePointer = null, frameScroll = null, suppressFrameClick = false, frameClickTimer;
    let crop = null, appliedCrop = null, clipStart = 0, clipEnd = 0, deleted = new FrameRanges(), undo = [], redo = [], playing = false, playbackVersion = 0, playTimer, pollTimer, reading = false;
    const maxFrameDurationMs = 0xffffff;
    const frameSpeedOptions = [50, 100, 150, 200];
    let frameDurationMs = 0, frameDurations = {}, speedPercent = 100;
    const defaultColor = { brightness: 0, saturation: 100, contrast: 100, gamma: 100 };
    let color = defaultColor, colorBeforeChange = null, showingBeforeColor = false;
    let lookAheadVersion = 0, aheadPage = null;
    let prepareRetry = null, createRetry = null, sessions = [], jobs = [], selectedJob = null, pointer = null, paintSerial = 0;
    const previewJobs = new Map();
    const exportJobs = new Map(), previewSignatures = new Map();
    let exportSubmitting = false, exportError = '', playerMode = 'edit', previousPlayerMode = 'edit';
    let actualPreview = false, previousPreview = '';
    let previewSubmitting = false, previewError = '';
    function currentPreview() { return previewJobs.get(session?.id); }
    function previewActive() { const job = currentPreview(); return previewSubmitting || Boolean(job && active(job.state)); }
    function currentExport() { return exportJobs.get(session?.id); }
    function exportActive() { return exportSubmitting || Boolean(currentExport() && active(currentExport().state)); }
    const imageCache = new Map(), frameTimes = new Map(), frameDelays = new Map();
    let navTarget = null, navTimer;
    const frameURL = options.frameURL || ((id, n, thumbnail = false) => `/edit-assets/sessions/${id}/${n}${thumbnail ? '?thumbnail=1' : ''}`);
    const resultURL = options.resultURL || (id => `/edit-assets/jobs/${id}`);
    function report(text, error = false) {
        if (dead)
            return;
        bindText(message, () => translateMessage(text));
        message.setAttribute('role', error ? 'alert' : 'status');
        scheduleLayout();
        if (exportDialog.open) {
            bindText(exportNotice, () => error ? translateMessage(text) : '');
            exportNotice.hidden = !error;
        }
    }
    async function unwrap(promise) {
        let timer;
        try {
            const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(translate("editor.noResponseReceivedCheckThePcJobListBefore"))), 15000); });
            const result = await Promise.race([promise, timeout]);
            if (!result.ok) {
                const e = new Error(translateError(result.error));
                e.code = result.error.code;
                throw e;
            }
            return result.data;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async function action(work) {
        if (busy || dead)
            return;
        busy = true;
        sync();
        report(translate("gallery.processing"));
        try {
            await work();
        }
        catch (e) {
            report(e.message || translate("editor.noResultReceivedCheckTheJobListOrTry"), true);
        }
        finally {
            busy = false;
            if (!dead)
                sync();
        }
    }
    function stopPlayback() { playing = false; playbackVersion++; lookAheadVersion++; aheadPage = null; clearTimeout(playTimer); bindText(play, () => translate('editor.player.play')); }
    const storageKey = () => `asterodia-edit-v1:${session.id}`;
    function persist() {
        if (!session || !crop)
            return;
        try {
            localStorage.setItem(storageKey(), JSON.stringify({ ...snapshot(), undo, redo }));
        }
        catch {
            report(translate("editor.browserStorageIsFullCouldNotSaveTheEditing"), true);
        }
    }
    function snapshot() {
        return {
            crop: { ...crop }, appliedCrop: appliedCrop ? { ...appliedCrop } : null, clipStart, clipEnd,
            deleted: deleted.toJSON().map(r => ({ ...r })), frameDurationMs, frameDurations, speedPercent, color,
        };
    }
    function restoreColor(value) {
        colorBeforeChange = null;
        showingBeforeColor = false;
        color = {
            brightness: Number.isInteger(value?.brightness) ? clamp(value.brightness, -100, 100) : defaultColor.brightness,
            saturation: Number.isInteger(value?.saturation) ? clamp(value.saturation, 0, 200) : defaultColor.saturation,
            contrast: Number.isInteger(value?.contrast) ? clamp(value.contrast, 100, 200) : defaultColor.contrast,
            gamma: Number.isInteger(value?.gamma) ? clamp(value.gamma, 50, 200) : defaultColor.gamma,
        };
    }
    function sameColor(left, right) {
        return left.brightness === right.brightness && left.saturation === right.saturation &&
            left.contrast === right.contrast && left.gamma === right.gamma;
    }
    function validFrameDuration(ms) { return Number.isInteger(ms) && ms >= 1 && ms <= maxFrameDurationMs; }
    function restoreFrameTiming(value) {
        frameDurationMs = validFrameDuration(value.frameDurationMs) ? value.frameDurationMs : 0;
        speedPercent = frameSpeedOptions.includes(value.speedPercent) ? value.speedPercent : 100;
        frameDurations = Object.fromEntries(Object.entries(value.frameDurations || {}).filter(([key, ms]) => {
            const n = Number(key);
            return Number.isInteger(n) && n >= 0 && n < session.frameCount && String(n) === key && validFrameDuration(ms);
        }));
    }
    function remember(previous) {
        scheduleResources();
        undo.push(previous);
        if (undo.length > 50)
            undo.shift();
        redo = [];
        createRetry = null;
        stopPlayback();
        persist();
        sync();
    }
    function restore(value) {
        stopFrameDrag(); anchor = null; frameSelectionBase.clear();
        crop = boundedCrop(value.crop, session.width, session.height);
        appliedCrop = boundedCrop(value.appliedCrop || value.crop, session.width, session.height);
        clipStart = clamp(value.clipStart || 0, 0, editableCount(session) - 1);
        clipEnd = clamp(value.clipEnd || editableCount(session), clipStart + 1, editableCount(session));
        deleted = validRanges(value.deleted);
        restoreFrameTiming(value);
        restoreColor(value.color);
        if (deleted.length >= session.frameCount)
            deleted.delete(session.frameCount - 1);
        selection.clear();
        persist();
        sync();
    }
    const setup = node('section', undefined, 'sbe-setup');
    const sourceSurface = node('section', undefined, 'sbe-source-surface');
    const sourceTitle = node('h3', () => (file?.title || translate("editor.editingPreview")));
    sourceSurface.append(sourceTitle);
    const playerHome = node('div', undefined, 'sbe-player-home');
    const player = node('section', undefined, 'sbe-player');
    bindAttribute(player, 'aria-label', () => translate('editor.editingPreview'));
    const playerModes = node('div', undefined, 'sbe-player-modes');
    const editMode = button(() => translate('editor.player.edit'), () => setPlayerMode('edit'), playerModes);
    const resultMode = button(() => translate('editor.player.result'), () => setPlayerMode('result'), playerModes);
    const actualMode = button(() => translate('editor.actualQualityPreview'), () => {
        stopPlayback(); source?.pause(); actualPreview = true; sync();
    }, playerModes);
    const playerViewport = node('div', undefined, 'sbe-player-viewport');
    player.append(playerModes, playerViewport); playerHome.append(player); sourceSurface.append(playerHome);
    function setPlayerMode(mode) {
        source?.pause(); stopPlayback(); actualPreview = false; playerMode = mode;
        if (mode !== 'result') showingBeforeColor = false;
        if (session?.options.quickVideo) quickCrop = mode === 'edit';
        sync(); scheduleLayout();
    }
    panels.edit.append(sourceSurface, setup);
    let source = null, paintedSession = null, quickCrop = false, preciseEdits = null, quickPrepareRetry = null;
    let preciseRequest = null, preciseError = '', frameDraftBeforeTrim = null;
    let initialFrameLoad = Boolean(file);
    const timeMode = value => value?.options.quickVideo || value?.options.kind === 'trim';
    if (file?.src && !sourceAnimation) {
        source = node('video');
        source.preload = 'metadata';
        source.controls = true;
        source.playsInline = true;
        source.className = 'sbe-source';
        playerViewport.append(source);
        source.addEventListener('error', () => report(translate("editor.thisBrowserCannotPlayTheOriginalUseTheEditing")));
    }
    const cropPlaceholder = node('p', () => (file ? translate("editor.readingTheOriginalVideoYouCanSelectARange") : translate("editor.chooseCreateGifOrWebpFromAVideoCard")), 'sbe-crop-placeholder');
    playerViewport.append(cropPlaceholder);
    const overview = node('details', undefined, 'sbe-overview');
    bindAttribute(overview, 'aria-label', () => translate("editor.videoOverview"));
    overview.append(node('summary', () => translate("editor.videoOverview")));
    const overviewStatus = node('p', () => translate("editor.representativeImagesAppearFirstLoadPreciseFramesOnlyFor"), 'sbe-hint');
    const overviewGrid = node('div', undefined, 'sbe-overview-grid');
    overview.append(overviewStatus, overviewGrid);
    sourceSurface.append(overview);
    let overviewDuration = file?.duration || 0, overviewFrameCount = 0;
    function videoDuration() {
        const actual = source?.duration;
        return Number.isFinite(actual) && actual > 0 ? actual : overviewDuration;
    }
    function selectOverview(index) {
        if (dead || busy || session && (!timeMode(session) || session.fileId !== file?.id)) return;
        const duration = overviewDuration || source?.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;
        const a = duration * index / 12;
        const span = Math.min(duration / 12, overviewFrameCount > 0 ? 1000 * duration / overviewFrameCount : duration / 12);
        const b = Math.min(duration, a + span);
        start.value = String(a); end.value = String(b); sourceRangeTouched = true;
        if (session?.state === 'ready' && timeMode(session)) {
            clipStart = clamp(Math.round((a-session.options.start)*1000), 0, editableCount(session)-1);
            clipEnd = clamp(Math.round((b-session.options.start)*1000), clipStart+1, editableCount(session));
            createRetry = null;
        }
        if (source) { source.pause(); try { source.currentTime = a; } catch {} }
        sync();
    }
    async function loadOverview() {
        if (!source || !api.overview) return;
        const tiles = Array.from({length:12}, (_, index) => {
            const tile = button(() => formatEditTime(overviewDuration * index / 12), () => selectOverview(index), overviewGrid);
            tile.className = 'sbe-overview-frame';
            bindAttribute(tile, 'aria-label', () => translate("editor.selectTheIntervalAt", {seconds:formatEditTime(overviewDuration * index / 12)}));
            const image = node('img'); image.hidden = true; image.draggable = false; image.alt = '';
            tile.prepend(image);
            return {tile,image};
        });
        // Show the beginning, end and middle first; each response updates one
        // tile without waiting for all frames, a session, or an encode worker.
        for (const index of [0,11,6,3,9,1,2,4,5,7,8,10]) {
            if (dead || preciseRequest || session && !timeMode(session)) return;
            try {
                const value = await unwrap(api.overview({fileId:file.id,index}));
                if (dead || preciseRequest || session && !timeMode(session)) return;
                overviewDuration = value.duration; overviewFrameCount = value.frameCount;
                if (!session && !(source.duration > 0) && !sourceRangeTouched && videoDuration() > 0) {
                    end.value = String(videoDuration());
                    if (maybePrepareInitialFrames()) return;
                    sync();
                }
                if (!value.image?.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid overview image');
                tiles[index].image.src = value.image; tiles[index].image.hidden = false;
                // Rebind only captions; replacing tile contents would discard images.
                for (const [n, {tile}] of tiles.entries()) {
                    const text = [...tile.childNodes].find(child => child.nodeType === 3);
                    if (text) text.textContent = formatEditTime(overviewDuration * n / 12);
                    bindAttribute(tile, 'aria-label', () => translate("editor.selectTheIntervalAt", {seconds:formatEditTime(overviewDuration * n / 12)}));
                }
            } catch {
                if (dead) return;
                tiles[index].tile.classList.add('is-unavailable');
            }
        }
    }
    const fields = node('div', undefined, 'sbe-fields');
    setup.append(fields);
    function field(label, element, parent = fields) { const wrap = node('label', label); wrap.append(element); parent.append(wrap); return element; }
    function numeric(label, value, min, max, step = 1, parent = fields) { const el = node('input'); el.type = 'number'; el.value = String(value); el.min = String(min); el.max = String(max); el.step = String(step); return field(label, el, parent); }
    const kind = node('select');
    for (const [value, text] of [['gif', () => translate("editor.createGif")], ['webp', () => translate("editor.createAnimatedWebp")], ['trim', () => translate("editor.trimVideo")]]) {
        const o = node('option', text);
        o.value = value;
        kind.append(o);
    }
    // This detached select holds the format shared by editing and export.
    const start = numeric(() => (translate("editor.startTimeSeconds")), 0, 0, file?.duration || 86400, .01);
    const end = numeric(() => (translate("editor.endTimeSeconds")), file?.duration || 3, .01, file?.duration || 86400, .01);
    const fps = numeric(() => (translate("editor.animationFps")), 10, 1, Number.MAX_SAFE_INTEGER);
    start.parentElement.hidden = end.parentElement.hidden = fps.parentElement.hidden = true;
    if (sourceAnimation) {
        fps.parentElement.hidden = true;
        kind.querySelector('option[value=trim]').disabled = true;
    }
    const mute = node('input');
    let sourceRangeTouched = false;
    mute.type = 'checkbox';
    field(() => (translate("editor.removeVideoAudio")), mute);
    const sourceRange = mountRangeControl(setup, { label: () => translate("editor.originalRangeSelection"), count: () => Math.max(1, Math.round((videoDuration() || 3) * 100)), values: () => [Math.round(+start.value * 100), Math.round(+end.value * 100)], format: n => formatEditTime(n / 100), change: (a, b, side) => {
            start.value = (a / 100).toFixed(2);
            end.value = (b / 100).toFixed(2);
            sourceRangeTouched = true;
            if (source) {
                source.pause();
                try {
                    source.currentTime = (side === 'start' ? a : Math.max(a, b - 1)) / 100;
                }
                catch { }
            }
        } });
    sourceRange.root.hidden = true;
    for (const input of [start, end])
        input.addEventListener('input', () => sourceRange.update());
    function useQuickVideo(duration, width, height) {
        useSession({ id: crypto.randomUUID(), localQuick: true, fileId: file.id, title: file.title || translate('media.video'), state: 'ready', width, height, frameCount: 0, progress: 100,
            options: { fileId: file.id, quickVideo: true, fullSource: true, kind: 'gif', start: 0, end: duration, fps: 1000 } });
    }
    source?.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(source.duration) && source.duration > 0) {
            start.max = end.max = String(source.duration);
            end.value = String(sourceRangeTouched ? Math.min(+end.value, source.duration) : source.duration);
            sourceRange.update();
            if (maybePrepareInitialFrames()) return;
            if (!session && !preciseRequest && !preciseError && source.videoWidth > 0 && source.videoHeight > 0)
                useQuickVideo(source.duration, source.videoWidth, source.videoHeight);
        }
    });
    source?.addEventListener('seeked', () => { if (session?.options.quickVideo && quickCrop) void paint(); });
    source?.addEventListener('loadeddata', () => { if (session?.options.quickVideo && quickCrop) void paint(); });
    if (sourceAnimation) {
        start.parentElement.hidden = end.parentElement.hidden = true;
        setup.append(node('p', () => (translate("editor.gifPreservesOriginalFramesAndTimingAfterPreparationChoose")), 'sbe-hint'));
    }
    const setupActions = node('div', undefined, 'sbe-actions');
    setup.append(setupActions);
    const sourceActions = node('div', undefined, 'sbe-actions sbe-source-actions');
    setupActions.append(sourceActions);
    if (source) {
        function setSourceBound(side) {
            if (timeMode(session) && session.state === 'ready') {
                const value = Math.round((source.currentTime-session.options.start)*1000);
                if (side === 'start') clipStart = clamp(value, 0, clipEnd-1);
                else clipEnd = clamp(value, clipStart+1, editableCount(session));
                start.value = String(frameTime(clipStart)); end.value = String(frameTime(clipEnd));
                createRetry = null; sync();
            } else { (side === 'start' ? start : end).value = source.currentTime.toFixed(2); sourceRange.update(); }
        }
        button(() => (translate("editor.setStartToCurrentPosition")), () => setSourceBound('start'), sourceActions);
        button(() => (translate("editor.setEndToCurrentPosition")), () => setSourceBound('end'), sourceActions);
    }
    function maybePrepareInitialFrames() {
        if (!initialFrameLoad || session || kind.value === 'trim') return false;
        const duration = videoDuration();
        if (!sourceAnimation && !(duration > 0 && duration <= maxAutomaticVideoSeconds)) return false;
        initialFrameLoad = false;
        void action(() => prepareFrames(undefined, true));
        return true;
    }
    async function prepareFrames(range, wholeSource = false) {
        if (!file)
            return;
        initialFrameLoad = false;
        const bounded = !wholeSource && !sourceAnimation && videoDuration() > 0;
        const req = { fileId: file.id, fullSource: !bounded, ...(bounded ? { originalFrames: true } : {}), start: bounded ? range?.start ?? (session?.state === 'ready' ? frameTime(clipStart) ?? +start.value : +start.value) : 0, end: bounded ? range?.end ?? (session?.state === 'ready' ? frameTime(clipEnd) ?? +end.value : +end.value) : 0, fps: 1000, width: 0, kind: 'gif' };
        if (session && !session.options.quickVideo && (deleted.length || undo.length) && !confirm(translate("editor.prepareNewFramesYouCanReopenTheCurrentDraft")))
            return;
        if (!prepareRetry || JSON.stringify(prepareRetry.payload) !== JSON.stringify(req))
            prepareRetry = { payload: req, id: crypto.randomUUID() };
        const request = { sessionId: session?.id };
        preciseRequest = request; preciseError = ''; sync();
        try {
            const value = await unwrap(api.prepare({ ...req, requestId: prepareRetry.id }));
            // Polling replaces session objects even when the selected draft is unchanged.
            if (dead || session?.id !== request.sessionId || preciseRequest !== request)
                return;
            prepareRetry = null;
            preciseEdits = crop ? { sessionId: value.id, crop: { ...crop }, appliedCrop: { ...(appliedCrop || crop) }, color } : null;
            useSession(value);
            if (active(value.state)) report(translate('editor.preparingFramesForTheSelectedRangeCheckProgressBelow'));
            await refresh();
        } catch (error) {
            if (!dead && session?.id === request.sessionId) preciseError = error.message;
            throw error;
        } finally {
            if (preciseRequest === request) preciseRequest = null;
            if (!dead) sync();
        }
    }
    const prepare = button(() => (translate('editor.preciseFrameEditing')), () => {
        if (session?.state !== 'ready' && videoDuration() > 0 && videoDuration() <= maxAutomaticVideoSeconds) void action(() => prepareFrames(undefined, true));
        else if (!sourceAnimation && videoDuration() > 0) openPreciseRange();
        else void action(() => prepareFrames());
    }, setupActions, 'sbe-primary');
    const loadSelectedFrames = button(() => translate('editor.precise.loadSelection'), () => action(() => prepareFrames()), setupActions, 'sbe-primary');
    setupActions.insertBefore(loadSelectedFrames, prepare);
    const rangeLoadHint = node('p', () => translate('editor.precise.loadSelectionHelp'), 'sbe-hint sbe-range-load-hint');
    setupActions.prepend(rangeLoadHint);
    const preciseDialog = node('dialog', undefined, 'sbe-precise-dialog');
    bindAttribute(preciseDialog, 'aria-label', () => translate('editor.precise.range'));
    preciseDialog.append(node('h2', () => translate('editor.precise.range')), node('p', () => translate('editor.precise.help'), 'sbe-hint'));
    const preciseFields = node('div', undefined, 'sbe-fields'); preciseDialog.append(preciseFields);
    const preciseStart = numeric(() => translate('editor.startTimeSeconds'), 0, 0, 86400, .01, preciseFields);
    const preciseEnd = numeric(() => translate('editor.endTimeSeconds'), 10, .01, 86400, .01, preciseFields);
    const preciseNotice = node('p', '', 'sbe-warning'); preciseNotice.setAttribute('role', 'alert'); preciseNotice.hidden = true;
    const preciseActions = node('div', undefined, 'sbe-actions'); preciseDialog.append(preciseNotice, preciseActions);
    let preciseBounds = { start: 0, end: 0 };
    button(() => translate('editor.precise.wholeSelection'), () => { preciseStart.value = String(preciseBounds.start); preciseEnd.value = String(preciseBounds.end); }, preciseActions);
    button(() => translate('common.cancel'), () => closePreciseRange(), preciseActions);
    const confirmPrecise = button(() => translate('editor.precise.load'), () => {
        const a = +preciseStart.value, b = +preciseEnd.value;
        if (preciseStart.value === '' || preciseEnd.value === '' || !Number.isFinite(a) || !Number.isFinite(b) || a < preciseBounds.start || b > preciseBounds.end || b <= a) {
            bindText(preciseNotice, () => translate('editor.precise.invalidRange')); preciseNotice.hidden = false; return;
        }
        closePreciseRange(); void action(() => prepareFrames({ start: a, end: b }));
    }, preciseActions, 'sbe-primary');
    function openPreciseRange() {
        if (busy || preciseDialog.open) return;
        const duration = videoDuration();
        preciseBounds = { start: session?.state === 'ready' ? frameTime(clipStart) ?? +start.value : +start.value, end: session?.state === 'ready' ? frameTime(clipEnd) ?? +end.value : +end.value };
        preciseBounds.start = Math.max(0, preciseBounds.start); preciseBounds.end = Math.min(duration, preciseBounds.end);
        const a = preciseBounds.end - preciseBounds.start <= suggestedRangeSeconds ? preciseBounds.start : Math.max(preciseBounds.start, Math.min(source?.currentTime || 0, preciseBounds.end - suggestedRangeSeconds));
        preciseStart.min = String(preciseBounds.start); preciseStart.max = preciseEnd.max = String(preciseBounds.end);
        preciseEnd.min = String(preciseBounds.start);
        preciseStart.value = String(a); preciseEnd.value = String(Math.min(preciseBounds.end, a + suggestedRangeSeconds)); preciseNotice.hidden = true;
        if (typeof preciseDialog.showModal === 'function') preciseDialog.showModal(); else preciseDialog.setAttribute('open', '');
        confirmPrecise.focus({ preventScroll: true });
    }
    function closePreciseRange() {
        if (typeof preciseDialog.close === 'function') preciseDialog.close(); else preciseDialog.removeAttribute('open');
        prepare.focus({ preventScroll: true });
    }
    preciseDialog.addEventListener('close', event => event.stopPropagation());
    preciseDialog.addEventListener('cancel', event => { event.preventDefault(); event.stopPropagation(); closePreciseRange(); });
    preciseDialog.addEventListener('keydown', event => { if (event.key === 'Escape' && !isComposing(event)) { event.preventDefault(); closePreciseRange(); } event.stopPropagation(); });
    dialog.append(preciseDialog);
    setup.append(node('p', () => (translate("editor.outputPreservesOriginalOrCroppedPixelsDeletedFramesAnd")), 'sbe-hint'));
    if (!file)
        setup.hidden = true;
    const workspace = node('section', undefined, 'sbe-workspace');
    workspace.hidden = true;
    panels.edit.append(workspace);
    const muteLabel = mute.parentElement;
    workspace.append(muteLabel);
    const summary = node('p', undefined, 'sbe-edit-summary');
    workspace.append(summary);
    const gifWorkspace = node('div', undefined, 'sbe-edit-layout');
    const editMain = node('div', undefined, 'sbe-edit-main'), frameAside = node('aside', undefined, 'sbe-frame-aside');
    bindAttribute(frameAside, 'aria-label', () => translate("editor.frameNavigation"));
    frameAside.hidden = true;
    frameAside.append(node('h3', () => (translate("editor.frames"))));
    const framePreparation = node('div', undefined, 'sbe-frame-preparation');
    framePreparation.setAttribute('role', 'status'); framePreparation.setAttribute('aria-live', 'polite');
    const framePreparationProgress = node('progress'); framePreparationProgress.max = 100;
    bindAttribute(framePreparationProgress, 'aria-label', () => translate('editor.preparingFrames'));
    const framePreparationMessage = node('p', '', 'sbe-hint');
    framePreparation.append(framePreparationProgress, framePreparationMessage); frameAside.append(framePreparation);
    editorBody.prepend(frameAside);
    gifWorkspace.append(editMain);
    workspace.append(gifWorkspace);
    const clipControl = mountRangeControl(workspace, { label: () => translate("editor.rangeToKeep"), count: () => editableCount(session), values: () => [clipStart, clipEnd || editableCount(session)], format: n => frameLabel(n),
        position: () => timeMode(session) && source ? Math.round((source.currentTime - session.options.start) * 1000) : current,
        seek: n => {
            if (session?.state !== 'ready') return;
            if (timeMode(session) && source) { source.pause(); source.currentTime = frameTime(n); }
            else seekFrame(n);
        }, change: (a, b, side, done, previous) => {
            stopPlayback();
            clipStart = a;
            clipEnd = b;
            if (timeMode(session)) {
                current = side === 'start' ? a : b - 1;
                start.value = String(frameTime(a)); end.value = String(frameTime(b));
                if (source) {
                    source.pause();
                    try {
                        source.currentTime = frameTime(current);
                    }
                    catch { }
                }
            }
            else
                seekFrame(side === 'start' ? a : b - 1);
            createRetry = null;
            if (done) {
                const before = snapshot();
                before.clipStart = previous?.[0] ?? a;
                before.clipEnd = previous?.[1] ?? b;
                remember(before);
            }
            void requestTiming(a);
            void requestTiming(b);
        } });
    clipControl.root.hidden = true;
    player.prepend(clipControl.root);
    sourceSurface.insertBefore(sourceRange.root, sourceSurface.children[1]);
    const stage = node('canvas', undefined, 'sbe-stage');
    stage.tabIndex = 0;
    bindAttribute(stage, 'aria-label', () => translate("editor.editCropAreaResizeAtEdgesAndCornersMove"));
    stage.style.cursor = 'default';
    const cropSurface = node('section', undefined, 'sbe-crop-surface');
    bindAttribute(cropSurface, 'aria-label', () => translate("editor.cropEditing"));
    cropSurface.hidden = true;
    const editTools = node('details', undefined, 'sbe-edit-tools'); editTools.hidden = true;
    bindAttribute(editTools, 'aria-label', () => translate('editor.frameEditing'));
    const editToolsToggle = node('summary', () => translate('editor.editOptions'));
    const editToolsBody = node('div', undefined, 'sbe-edit-tools-body');
    editTools.append(editToolsToggle, editToolsBody);
    editToolsBody.append(cropSurface, gifWorkspace);
    const frameSetup = node('details', undefined, 'sbe-frame-setup');
    frameSetup.append(node('summary', () => translate('editor.frameSetup'))); editToolsBody.append(frameSetup);
    editTools.addEventListener('keydown', event => {
        if (event.key === 'Escape' && editTools.open && !isComposing(event)) {
            event.preventDefault(); event.stopPropagation();
            editTools.open = false; editToolsToggle.focus({ preventScroll: true });
        }
    });
    dialog.addEventListener('click', event => {
        if (editTools.open && !editTools.contains(event.target)) editTools.open = false;
    });
    playerViewport.append(stage);
    const magnifier = node('div', undefined, 'sbe-magnifier');
    magnifier.hidden = true;
    magnifier.setAttribute('aria-hidden', 'true');
    const magnifierCanvas = node('canvas');
    magnifier.append(magnifierCanvas, node('span', undefined, 'sbe-magnifier-crosshair'), node('span', '4×', 'sbe-magnifier-label'));
    dialog.append(magnifier);
    let magnifierImage = null;
    function drawMagnifier() {
        if (!pointer || !magnifierImage || magnifierImage.sessionId !== session?.id || dead) {
            magnifier.hidden = true;
            return;
        }
        const rect = stage.getBoundingClientRect();
        if (!rect.width || !rect.height) { magnifier.hidden = true; return; }
        const bounds = dialog.getBoundingClientRect(), gap = 24;
        const outerWidth = Math.min(192, Math.max(1, (bounds.width || view.innerWidth) - 16));
        const outerHeight = Math.min(160, Math.max(1, (bounds.height || view.innerHeight) - 16));
        const minX = Math.max(8, bounds.left + 8), maxX = Math.min(view.innerWidth - 8, bounds.right - 8) - outerWidth;
        const minY = Math.max(8, bounds.top + 8), maxY = Math.min(view.innerHeight - 8, bounds.bottom - 8) - outerHeight;
        let left = pointer.clientX + gap, top = pointer.clientY - outerHeight / 2;
        if (left > maxX) left = pointer.clientX - gap - outerWidth;
        if (left < minX) {
            left = pointer.clientX - outerWidth / 2;
            top = pointer.clientY - gap - outerHeight;
            if (top < minY) top = pointer.clientY + gap;
        }
        magnifier.style.width = outerWidth + 'px';
        magnifier.style.height = outerHeight + 'px';
        magnifier.style.left = clamp(left, minX, Math.max(minX, maxX)) + 'px';
        magnifier.style.top = clamp(top, minY, Math.max(minY, maxY)) + 'px';
        magnifier.hidden = false;
        const width = Math.max(1, magnifierCanvas.clientWidth || outerWidth - 2), height = Math.max(1, magnifierCanvas.clientHeight || outerHeight - 2);
        const density = view.devicePixelRatio || 1;
        magnifierCanvas.width = Math.max(1, Math.round(width * density));
        magnifierCanvas.height = Math.max(1, Math.round(height * density));
        const image = magnifierImage.image, imageWidth = image.width || session.width, imageHeight = image.height || session.height;
        const center = point({ clientX: pointer.clientX, clientY: pointer.clientY });
        const sampleWidth = width / 4 * imageWidth / rect.width, sampleHeight = height / 4 * imageHeight / rect.height;
        const x = center.x * imageWidth / session.width - sampleWidth / 2, y = center.y * imageHeight / session.height - sampleHeight / 2;
        const ctx = magnifierCanvas.getContext('2d');
        if (!ctx) { magnifier.hidden = true; return; }
        ctx.fillStyle = '#071118';
        ctx.fillRect(0, 0, magnifierCanvas.width, magnifierCanvas.height);
        ctx.drawImage(image, x, y, sampleWidth, sampleHeight, 0, 0, magnifierCanvas.width, magnifierCanvas.height);
        const sx = magnifierCanvas.width / sampleWidth, sy = magnifierCanvas.height / sampleHeight;
        const cropX = (crop.x * imageWidth / session.width - x) * sx, cropY = (crop.y * imageHeight / session.height - y) * sy;
        const cropWidth = crop.width * imageWidth / session.width * sx, cropHeight = crop.height * imageHeight / session.height * sy;
        ctx.fillStyle = '#0005';
        ctx.beginPath(); ctx.rect(0, 0, magnifierCanvas.width, magnifierCanvas.height); ctx.rect(cropX, cropY, cropWidth, cropHeight); ctx.fill('evenodd');
        ctx.strokeStyle = '#a1ead5'; ctx.lineWidth = 2 * density;
        ctx.strokeRect(cropX, cropY, cropWidth, cropHeight);
    }
    const cropFields = node('div', undefined, 'sbe-fields');
    cropSurface.append(cropFields);
    const cropInputs = {};
    let cropMode = 'adjust';
    const drawArea = button(() => (translate("editor.drawNewArea")), () => { cropMode = 'draw'; stage.style.cursor = 'crosshair'; drawArea.setAttribute('aria-pressed', 'true'); adjustArea.setAttribute('aria-pressed', 'false'); report(translate("editor.dragOverTheVideoToDrawANewCrop")); }, cropFields);
    const adjustArea = button(() => (translate("editor.moveOrResizeArea")), () => { cropMode = 'adjust'; stage.style.cursor = 'default'; drawArea.setAttribute('aria-pressed', 'false'); adjustArea.setAttribute('aria-pressed', 'true'); report(translate("editor.moveInsideTheAreaOrResizeAtItsEdges")); }, cropFields);
    drawArea.setAttribute('aria-pressed', 'false');
    adjustArea.setAttribute('aria-pressed', 'true');
    for (const [key, label] of [['x', () => translate("editor.left")], ['y', () => translate("editor.top")], ['width', () => translate("editor.width")], ['height', () => translate("editor.height")]]) {
        const input = numeric(label, 0, 0, Number.MAX_SAFE_INTEGER, 1, cropFields);
        cropInputs[key] = input;
        let before = null;
        input.addEventListener('focus', () => {
            if (crop)
                before = snapshot();
        });
        input.addEventListener('input', () => {
            if (!session || !crop || input.value === '')
                return;
            crop = boundedCrop({ ...crop, [key]: +input.value }, session.width, session.height);
            stopPlayback();
            persist();
            void paint();
        });
        input.addEventListener('change', () => {
            if (!session || !crop)
                return;
            const previous = before || snapshot();
            before = null;
            crop = boundedCrop({ ...crop, [key]: +input.value }, session.width, session.height);
            remember(previous);
        });
    }
    button(() => (translate("editor.fullArea")), () => {
        if (!session)
            return;
        const before = snapshot();
        crop = { x: 0, y: 0, width: session.width, height: session.height };
        remember(before);
    }, cropFields);
    cropSurface.append(node('p', () => (translate("editor.dragEdgesOrCornersToResizeOrDragInside")), 'sbe-hint'));
    const frameActions = node('div', undefined, 'sbe-actions sbe-frame-actions');
    player.append(frameActions);
    const previousFrame = button(() => (translate("editor.previousFrame")), () => { seekFrame(Math.max(0, current - 1)); }, frameActions);
    const nextFrame = button(() => (translate("editor.nextFrame")), () => { seekFrame(Math.min(session.frameCount - 1, current + 1)); }, frameActions);
    const position = node('span', undefined, 'sbe-frame-position');
    frameActions.append(position, editTools);
    const colorControls = node('div', undefined, 'sbe-color-controls');
    colorControls.setAttribute('role', 'group');
    bindAttribute(colorControls, 'aria-label', () => translate('editor.color.controls'));
    player.append(colorControls);
    const colorSliders = {
        brightness: colorSlider('brightness', -100, 100),
        saturation: colorSlider('saturation', 0, 200),
        contrast: colorSlider('contrast', 100, 200),
        gamma: colorSlider('gamma', 50, 200),
    };
    const colorButtons = node('div', undefined, 'sbe-color-buttons');
    colorControls.append(colorButtons);
    const resetColor = button(() => translate('editor.color.reset'), () => {
        const before = colorBeforeChange || snapshot();
        colorBeforeChange = null;
        color = defaultColor;
        showColorPreview();
        if (!sameColor(before.color, color)) remember(before);
    }, colorButtons);
    const compareColor = button(() => translate('editor.color.compare'), event => {
        if (event.detail === 0) setColorComparison(!showingBeforeColor);
    }, colorButtons);
    compareColor.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary) return;
        compareColor.setPointerCapture?.(event.pointerId);
        setColorComparison(true);
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
        compareColor.addEventListener(event, () => setColorComparison(false));
    }
    for (const event of ['keydown', 'keyup']) {
        compareColor.addEventListener(event, key => {
            if (key.key !== ' ' && key.key !== 'Enter') return;
            key.preventDefault();
            key.stopPropagation();
            setColorComparison(key.type === 'keydown');
        });
    }
    function setColorComparison(active) {
        if (showingBeforeColor === active) return;
        showingBeforeColor = active;
        if (active && (playerMode !== 'result' || actualPreview)) setPlayerMode('result');
        else syncColorControls();
    }
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const colorFilterSVG = doc.createElementNS(svgNamespace, 'svg');
    colorFilterSVG.classList.add('sbe-color-filter');
    colorFilterSVG.setAttribute('aria-hidden', 'true');
    colorFilterSVG.setAttribute('width', '0');
    colorFilterSVG.setAttribute('height', '0');
    const gammaFilter = doc.createElementNS(svgNamespace, 'filter');
    gammaFilter.id = 'sbe-gamma-' + crypto.randomUUID();
    gammaFilter.setAttribute('color-interpolation-filters', 'sRGB');
    const gammaTransfer = doc.createElementNS(svgNamespace, 'feComponentTransfer');
    const gammaChannels = ['R', 'G', 'B'].map(channel => {
        const component = doc.createElementNS(svgNamespace, 'feFunc' + channel);
        component.setAttribute('type', 'gamma');
        gammaTransfer.append(component);
        return component;
    });
    gammaFilter.append(gammaTransfer);
    colorFilterSVG.append(gammaFilter);
    dialog.append(colorFilterSVG);
    function colorSlider(key, min, max) {
        const label = node('label');
        const name = node('span', () => translate('editor.color.' + key), 'sbe-color-label');
        const slider = node('input');
        slider.type = 'range'; slider.min = String(min); slider.max = String(max); slider.step = '1';
        bindAttribute(slider, 'aria-label', () => translate('editor.color.' + key));
        const value = node('span', undefined, 'sbe-color-value');
        value.setAttribute('aria-hidden', 'true');
        label.append(name, slider, value);
        colorControls.append(label);
        function apply() {
            const target = slider.valueAsNumber;
            if (!Number.isInteger(target) || target === color[key]) return;
            if (!colorBeforeChange) colorBeforeChange = snapshot();
            color = { ...color, [key]: target };
            showColorPreview();
        }
        slider.addEventListener('input', apply);
        slider.addEventListener('change', () => {
            apply();
            const before = colorBeforeChange;
            colorBeforeChange = null;
            if (before && !sameColor(before.color, color)) remember(before);
        });
        return { slider, value };
    }
    function syncColorControls() {
        for (const [key, { slider, value }] of Object.entries(colorSliders)) {
            const amount = color[key];
            const label = key === 'brightness' ? (amount > 0 ? '+' + amount : String(amount)) : amount + '%';
            slider.value = String(amount);
            slider.setAttribute('aria-valuetext', label);
            slider.disabled = busy;
            value.textContent = label;
        }
        const neutral = sameColor(color, defaultColor);
        resetColor.disabled = compareColor.disabled = busy || neutral;
        if (compareColor.disabled) showingBeforeColor = false;
        compareColor.setAttribute('aria-pressed', String(showingBeforeColor));
        if (neutral || showingBeforeColor) {
            previewCanvas.style.filter = '';
            return;
        }
        let filter = `saturate(${color.saturation}%) brightness(${100 + color.brightness}%) contrast(${color.contrast}%)`;
        if (color.gamma !== 100) {
            for (const channel of gammaChannels) channel.setAttribute('exponent', String(100 / color.gamma));
            filter += ` url(#${gammaFilter.id})`;
        }
        previewCanvas.style.filter = filter;
    }
    function showColorPreview() {
        if (playerMode !== 'result' || actualPreview) setPlayerMode('result');
        else { syncColorControls(); syncPreview(); }
    }
    const rangeActions = node('div', undefined, 'sbe-actions');
    const rangeSelection = node('details', undefined, 'sbe-frame-range-details');
    rangeSelection.append(node('summary', () => translate('editor.selectFrameRange')));
    const rangeInputs = node('div', undefined, 'sbe-fields'); rangeSelection.append(rangeInputs);
    editMain.append(rangeSelection, rangeActions);
    const rangeFrom = numeric(() => (translate("editor.selectionStartNumber")), 1, 1, Number.MAX_SAFE_INTEGER, 1, rangeInputs), rangeTo = numeric(() => (translate("editor.selectionEndNumber")), 1, 1, Number.MAX_SAFE_INTEGER, 1, rangeInputs);
    button(() => (translate("editor.selectRange")), () => { selection = selectedFrameRange(Math.max(0, +rangeFrom.value - 1), Math.min(session.frameCount - 1, +rangeTo.value - 1)); anchor = Math.max(0, +rangeFrom.value - 1); frameSelectionBase = new FrameRanges(selection.ranges); sync(); }, rangeInputs);
    button(() => (translate("gallery.selection.clear")), () => { selection.clear(); anchor = null; frameSelectionBase.clear(); sync(); }, rangeInputs);
    const deleteButton = button(() => (translate("editor.deleteSelectedFrames")), () => {
        if (!session || !selection.size || busy)
            return;
        const combined = new FrameRanges([...deleted.ranges, ...selection.ranges]);
        if (combined.ranges.reduce((n, r) => n + Math.max(0, Math.min(r.last, clipEnd - 1) - Math.max(r.first, clipStart) + 1), 0) >= clipEnd - clipStart)
            return report(translate("editor.keepAtLeastOneFrame"), true);
        const before = snapshot();
        deleted = combined;
        selection.clear();
        anchor = null; frameSelectionBase.clear();
        remember(before);
        grid.focus({ preventScroll: true });
    }, rangeActions);
    const undoButton = button(() => (translate("editor.undo")), () => {
        if (!undo.length)
            return;
        stopPlayback();
        redo.push(snapshot());
        restore(undo.pop());
    }, rangeActions);
    const redoButton = button(() => (translate("editor.redo")), () => {
        if (!redo.length)
            return;
        stopPlayback();
        undo.push(snapshot());
        restore(redo.pop());
    }, rangeActions);
    [previousFrame, nextFrame, deleteButton, undoButton, redoButton].forEach(describeShortcut);
    const applyCrop = button(() => (translate("editor.applyCropToAllFrames")), () => {
        if (!crop || JSON.stringify(crop) === JSON.stringify(appliedCrop))
            return;
        const before = snapshot();
        appliedCrop = { ...crop };
        remember(before);
        report(translate("editor.appliedTheSameCropAreaToAllRetainedFrames"));
    }, frameActions, 'sbe-primary sbe-apply-crop');
    const cropState = node('p', '', 'sbe-hint');
    cropFields.append(cropState);
    const grid = node('nav', undefined, 'sbe-frames');
    bindAttribute(grid, 'aria-label', () => translate("editor.gifFrameList"));
    grid.tabIndex = 0;
    const frameSelectionCount = node('p', () => (translate("editor.selectWithShiftCtrlClickOrDrag")), 'sbe-frame-selection');
    frameSelectionCount.setAttribute('aria-live', 'polite');
    frameAside.append(frameSelectionCount);
    const bulkTiming = node('div', undefined, 'sbe-actions sbe-bulk-timing');
    const bulkDuration = numeric(() => translate('editor.frameTiming.allDuration'), '', 1, maxFrameDurationMs, 1, bulkTiming);
    const applyBulkDuration = button(() => translate('editor.frameTiming.applyAll'), () => {
        const ms = bulkDuration.valueAsNumber;
        if (!validFrameDuration(ms) || frameDurationMs === ms && !Object.keys(frameDurations).length) return;
        const before = snapshot();
        frameDurationMs = ms;
        frameDurations = {};
        remember(before);
    }, bulkTiming);
    bulkDuration.addEventListener('input', () => { applyBulkDuration.disabled = !validFrameDuration(bulkDuration.valueAsNumber); });
    bulkDuration.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !isComposing(event)) { event.preventDefault(); applyBulkDuration.click(); }
    });
    const speedLabel = node('label', () => translate('editor.frameTiming.speed'), 'sbe-frame-speed');
    const frameSpeed = node('select');
    for (const percent of frameSpeedOptions) {
        const option = node('option', () => translate('editor.frameTiming.speedValue', {
            speed: new Intl.NumberFormat(getLocale()).format(percent / 100),
        }));
        option.value = String(percent);
        frameSpeed.append(option);
    }
    frameSpeed.value = String(speedPercent);
    frameSpeed.addEventListener('change', () => {
        const value = Number(frameSpeed.value);
        if (!frameSpeedOptions.includes(value) || value === speedPercent) return;
        const before = snapshot();
        speedPercent = value;
        remember(before);
    });
    speedLabel.append(frameSpeed);
    bulkTiming.append(speedLabel);
    frameAside.append(bulkTiming);
    frameAside.append(grid);
    const paging = node('div', undefined, 'sbe-actions');
    frameAside.append(paging);
    const prevPage = button(() => translate('editor.previousFrames', { count: frameBatchSize }), () => { page--; navTarget = Math.max(0, page * frameBatchSize); void renderFrames(); }, paging), pageText = node('span');
    paging.append(pageText);
    const nextPage = button(() => translate('editor.nextFrames', { count: frameBatchSize }), () => { page++; navTarget = Math.min(session.frameCount - 1, page * frameBatchSize); void renderFrames(); }, paging);
    const previewBox = playerViewport;
    const play = button(() => (translate("editor.playEditedOutput")), () => {
        if (timeMode(session) && source) {
            if (!source.paused) { source.pause(); return; }
            if (source.currentTime < frameTime(clipStart) || source.currentTime >= frameTime(clipEnd)) source.currentTime = frameTime(clipStart);
            source.play().catch(() => report(translate('editor.couldNotPlayTheOriginalRange'), true));
            return;
        }
        if (playing)
            return stopPlayback();
        playing = true;
        const version = ++playbackVersion;
        bindText(play, () => translate("editor.stopPlayback"));
        let n = current, originalTiming = 0;
        const customTiming = speedPercent !== 100 || Object.keys(frameDurations).some(n => retainsFrame(Number(n)));
        async function tick() {
            if (!playing || dead || version !== playbackVersion)
                return;
            const index = nextRetained(n);
            if (index === null)
                return stopPlayback();
            if (index < n) originalTiming = 0;
            n = index + 1;
            try {
                const img = await frameImage(index, { valid: () => !dead && playing && version === playbackVersion });
                if (!playing || dead || version !== playbackVersion)
                    return;
                current = index;
                void paint();
                bindText(position, () => framePosition(index));
                clipControl.update(index);
                const row = navScrollFor(index), viewport = grid.clientHeight || 320;
                if (row < grid.scrollTop) grid.scrollTop = row;
                else if (row + rowHeight > grid.scrollTop + viewport) grid.scrollTop = row + rowHeight - viewport;
                renderFrames();
                drawPreview(img);
                prepareAhead(index);
                const edited = frameDurations[index] ?? frameDurationMs;
                let ms = originalFrameDuration(index) ?? 1000 / session.options.fps;
                if (edited) {
                    ms = outputFrameDuration(edited);
                } else if (customTiming) {
                    const next = originalTiming + scaledFrameDuration(ms);
                    ms = roundedFrameDuration(next) - roundedFrameDuration(originalTiming);
                    originalTiming = next;
                }
                playTimer = setTimeout(tick, Math.max(1, ms));
            }
            catch {
                if (version !== playbackVersion)
                    return;
                stopPlayback();
                report(translate("editor.couldNotLoadFramesCheckThePcConnection"), true);
            }
        }
        void tick();
    }, frameActions);
    play.setAttribute('aria-keyshortcuts', 'Space');
    play.classList.add('sbe-key-hint'); play.setAttribute('data-shortcut', 'Space');
    bindAttribute(play, 'title', () => `${translate('common.playPause')} (Space)`);
    frameActions.prepend(play);
    function handlePlaybackKey(event) {
        const space = event.key === ' ' || event.code === 'Space';
        if (!space || event.defaultPrevented || isComposing(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
            || isTextInput(event.target) || event.target.closest?.('summary') || frameActions.hidden || play.disabled) return false;
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) play.click();
        return true;
    }
    const previewCanvas = node('canvas');
    bindAttribute(previewCanvas, 'aria-label', () => translate("editor.previewWithCropAndDeletions"));
    previewBox.append(previewCanvas);
    function paintQuickPreview() {
        clearTimeout(playTimer);
        if (dead || !source || !session?.options.quickVideo || source.readyState < 2 || playerMode !== 'result' || kind.value === 'trim' || actualPreview) return;
        drawPreview(source);
        if (!source.paused) playTimer = setTimeout(paintQuickPreview, 33);
    }
    let playbackFrame = null;
    function followPlayback() {
        playbackFrame = null;
        if (dead || !source || !timeMode(session)) return;
        clipControl.update();
        if (!source.paused) playbackFrame = view.requestAnimationFrame(followPlayback);
    }
    function stopFollowingPlayback() {
        if (playbackFrame !== null) view.cancelAnimationFrame(playbackFrame);
        playbackFrame = null;
    }
    source?.addEventListener('play', () => {
        bindText(play, () => translate('editor.stopPlayback'));
        stopFollowingPlayback(); followPlayback();
        clearTimeout(playTimer); paintQuickPreview();
    });
    source?.addEventListener('pause', () => { stopFollowingPlayback(); clearTimeout(playTimer); bindText(play, () => translate('editor.player.play')); });
    source?.addEventListener('seeked', () => {
        if (timeMode(session)) {
            clipControl.update();
            bindText(position, () => formatEditTime(source.currentTime));
        }
        if (playerMode === 'result' && session?.options.quickVideo) paintQuickPreview();
    });
    source?.addEventListener('timeupdate', () => {
        if (!session || !timeMode(session)) return;
        if (!source.paused && source.currentTime >= frameTime(clipEnd)) source.currentTime = frameTime(clipStart);
        bindText(position, () => formatEditTime(source.currentTime));
        clipControl.update();
    });
    let layoutFrame = null, lastPreview = null;
    function fitCanvas(canvas, width, height) {
        const paneWidth = mainPane.clientWidth;
        const fallbackWidth = (paneWidth || dialog.clientWidth || view.innerWidth) - 40 - (paneWidth || frameAside.hidden ? 0 : 156);
        const availableWidth = Math.max(1, canvas.parentElement.clientWidth || fallbackWidth);
        const bodyHeight = editorBody.clientHeight || Math.max(1, view.innerHeight - (heading.offsetHeight || 80) - 32);
        const availableHeight = canvas.parentElement.clientHeight || bodyHeight * .6;
        const scale = Math.min(availableWidth / width, Math.max(1, availableHeight) / height);
        const size = { width: width * scale, height: height * scale };
        canvas.style.width = size.width + 'px';
        canvas.style.height = size.height + 'px';
        return size;
    }
    function fitPlayerViewport() {
        if (currentTab !== 'edit' || editorBody.hidden || player.parentElement !== playerHome || !mainPane.clientHeight) return;
        const pane = mainPane.getBoundingClientRect(), viewport = playerViewport.getBoundingClientRect(), contents = content.getBoundingClientRect();
        if (!viewport.width || !contents.height) return;
        const above = viewport.top - pane.top + mainPane.scrollTop;
        const below = Math.max(0, contents.bottom - viewport.bottom);
        const height = Math.max(colorControls.hidden ? 160 : 1, Math.floor(mainPane.clientHeight - above - below));
        playerHome.style.setProperty('--sbe-player-height', height + 'px');
    }
    function updateLayout() {
        layoutFrame = null;
        if (dead || !session || session.state !== 'ready')
            return;
        fitPlayerViewport();
        if (session.options.kind === 'trim') return;
        fitCanvas(stage, session.width, session.height);
        if (lastPreview?.sessionId === session.id)
            drawPreview(lastPreview.image);
        drawMagnifier();
        renderFrames();
    }
    function scheduleLayout() {
        if (!dead && layoutFrame === null)
            layoutFrame = view.requestAnimationFrame(updateLayout);
    }
    const resizeObserver = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(scheduleLayout) : null;
    resizeObserver?.observe(editorBody);
    resizeObserver?.observe(mainPane);
    resizeObserver?.observe(grid);
    resizeObserver?.observe(content);
    resizeObserver?.observe(playerViewport);
    view.addEventListener('resize', scheduleLayout);
    mainPane.addEventListener('toggle', scheduleLayout, true);
    const qualityBox = node('section', undefined, 'sbe-quality');
    // The native dialog keeps the editor inert and traps focus while exporting.
    const exportDialog = node('dialog', undefined, 'sbe-export-dialog');
    bindAttribute(exportDialog, 'aria-label', () => translate('editor.export.settings'));
    const exportHeader = node('header', undefined, 'sbe-export-heading');
    exportHeader.append(node('h2', () => translate('editor.export.settings')));
    button(() => translate('common.close'), () => closeExport(), exportHeader);
    const exportBody = node('div', undefined, 'sbe-export-body');
    const exportPreview = node('section', undefined, 'sbe-export-preview');
    const exportOptions = node('aside', undefined, 'sbe-export-options');
    bindAttribute(exportOptions, 'aria-label', () => translate('editor.export.options'));
    exportOptions.append(node('h3', () => translate('editor.export.options')), qualityBox);
    const exportFormat = node('select');
    for (const [value, label] of [['gif', 'GIF'], ['webp', 'WebP'], ['trim', () => translate('editor.trimVideo')]]) {
        const option = node('option', label); option.value = value; exportFormat.append(option);
    }
    const exportFormatField = node('div', undefined, 'sbe-fields');
    field(() => translate('editor.export.format'), exportFormat, exportFormatField);
    exportOptions.insertBefore(exportFormatField, qualityBox);
    const exportTiming = node('p', undefined, 'sbe-hint');
    exportOptions.insertBefore(exportTiming, qualityBox);
    exportOptions.insertBefore(muteLabel, qualityBox);
    exportFormat.addEventListener('change', () => { kind.value = exportFormat.value; actualPreview = false; loadQuality(); sync(); });
    exportBody.append(exportPreview, exportOptions);
    const exportFooter = node('footer', undefined, 'sbe-export-footer');
    const exportActions = node('div', undefined, 'sbe-export-actions');
    const exportNotice = node('p', '', 'sbe-warning'); exportNotice.hidden = true; exportNotice.setAttribute('role', 'alert');
    exportFooter.append(exportActions);
    exportDialog.append(exportHeader, exportBody, exportFooter); dialog.append(exportDialog);
    function openExport() {
        if (!session || session.state !== 'ready' || exportDialog.open) return;
        previousPlayerMode = playerMode;
        stopPlayback(); source?.pause(); playerMode = 'result'; actualPreview = false;
        exportPreview.prepend(player);
        exportNotice.hidden = true;
        if (typeof exportDialog.showModal === 'function') exportDialog.showModal();
        else exportDialog.setAttribute('open', '');
        sync(); scheduleLayout();
        (cropSaveNotice.hidden ? save : applyPendingCrop).focus({ preventScroll: true });
    }
    function restorePlayer() {
        stopPlayback(); source?.pause(); playerHome.append(player);
        actualPreview = false; playerMode = previousPlayerMode;
        if (!dead) { sync(); scheduleLayout(); openSave.focus({ preventScroll: true }); }
    }
    function closeExport() {
        if (!exportDialog.open) return;
        if (typeof exportDialog.close === 'function') exportDialog.close();
        else { exportDialog.removeAttribute('open'); restorePlayer(); }
    }
    exportDialog.addEventListener('close', event => { event.stopPropagation(); restorePlayer(); });
    exportDialog.addEventListener('cancel', event => { event.preventDefault(); event.stopPropagation(); closeExport(); });
    exportDialog.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !isComposing(event)) { event.preventDefault(); closeExport(); }
        if (exportDialog.open) handlePlaybackKey(event);
        event.stopPropagation();
    });
    const preset = node('select');
    for (const [value, text] of [['small', () => translate("editor.smallSize")], ['balanced', () => translate("editor.balanced")], ['high', () => translate("editor.highQuality")], ['max', () => translate("editor.maximumQuality")], ['custom', () => translate("gallery.custom")]]) {
        const o = node('option', text);
        o.value = value;
        preset.append(o);
    }
    field(() => (translate("editor.qualityPreset")), preset, qualityBox);
    const quality = numeric(() => (translate("editor.quality1100")), 80, 1, 100, 1, qualityBox);
    const compression = node('select');
    for (const [value, text] of [['lossy', () => translate("editor.lossy")], ['lossless', () => translate("editor.lossless")]]) {
        const option = node('option', text); option.value = value; compression.append(option);
    }
    field(() => (translate("editor.webpCompression")), compression, qualityBox);
    const advanced = node('details', undefined, 'sbe-quality-advanced');
    advanced.append(node('summary', () => (translate("editor.advancedSettings"))));
    const advancedFields = node('div', undefined, 'sbe-advanced-fields');
    advanced.append(advancedFields); qualityBox.append(advanced);
    const effort = node('select');
    for (const [value, text] of [['fast', () => translate("editor.fast")], ['normal', () => translate("editor.normal")], ['precise', () => translate("editor.precise")]]) {
        const o = node('option', text);
        o.value = value;
        effort.append(o);
    }
    field(() => (translate("editor.compressionLevel")), effort, advancedFields);
    const dither = node('select');
    for (const [value, text] of [['auto', () => translate("download.auto")], ['sierra2_4a', () => translate("editor.sierraBalanced")], ['sierra3', () => translate("editor.sierra3Precise")], ['floyd_steinberg', 'Floyd–Steinberg'], ['bayer', () => translate("editor.bayerRegularPattern")], ['atkinson', 'Atkinson'], ['none', () => translate("editor.none")]]) {
        const option = node('option', text); option.value = value; dither.append(option);
    }
    field(() => (translate("editor.gifDithering")), dither, advancedFields);
    const webpPreset = node('select');
    for (const [value, text] of [['none', () => translate("editor.default")], ['photo', () => translate("editor.photo")], ['drawing', () => translate("editor.picture")], ['icon', () => translate("editor.icon")], ['text', () => translate("editor.text")]]) {
        const option = node('option', text); option.value = value; webpPreset.append(option);
    }
    field(() => (translate("editor.webpOptimizationType")), webpPreset, advancedFields);
    const algorithmHint = node('p', '', 'sbe-hint'); advanced.append(algorithmHint);
    let qualityFormat = 'gif';
    function qualityValue() {
        const webp = kind.value === 'webp', lossless = webp && compression.value === 'lossless';
        const optimization = webp && !lossless ? webpPreset.value : 'none';
        return { preset: preset.value, quality: +quality.value, effort: optimization !== 'none' ? 'normal' : effort.value, lossless,
            ...(!webp && dither.value !== 'auto' ? { dither: dither.value } : {}), ...(optimization !== 'none' ? { webpPreset: optimization } : {}) };
    }
    function loadQuality() {
        qualityFormat = kind.value === 'webp' ? 'webp' : 'gif';
        let v;
        try {
            v = JSON.parse(readPreference('asterodia-quality:' + qualityFormat) || 'null');
        }
        catch { }
        preset.value = ['small', 'balanced', 'high', 'max', 'custom'].includes(v?.preset) ? v.preset : 'balanced';
        quality.value = String(clamp(v?.quality || 80, 1, 100));
        effort.value = ['fast', 'normal', 'precise'].includes(v?.effort) ? v.effort : 'normal';
        compression.value = v?.lossless ? 'lossless' : 'lossy';
        dither.value = [...dither.options].some(option => option.value === v?.dither) ? v.dither : 'auto';
        webpPreset.value = [...webpPreset.options].some(option => option.value === v?.webpPreset) ? v.webpPreset : 'none';
        syncQuality();
    }
    function syncQuality() {
        const webp = kind.value === 'webp', lossless = compression.value === 'lossless';
        quality.disabled = preset.value !== 'custom';
        quality.parentElement.hidden = preset.value !== 'custom';
        effort.disabled = preset.value !== 'custom' || webp && !lossless && webpPreset.value !== 'none';
        compression.parentElement.hidden = !webp;
        dither.parentElement.hidden = webp;
        webpPreset.parentElement.hidden = !webp;
        webpPreset.disabled = lossless;
        bindText(algorithmHint, () => !webp ? translate("editor.ditheringRepresentsGradientsUsingGifSLimitedColorsAuto") : lossless ? translate("editor.optimizationTypeDoesNotApplyToLosslessCompression") : webpPreset.value === 'none' ? translate("editor.chooseCompressionSettingsForTheContentLeaveRegularVideos") : translate("editor.selectingAnOptimizationTypeSetsCompressionAutomatically"));
        if (preset.value !== 'custom') {
            quality.value = String({ small: 60, balanced: 80, high: 95, max: 100 }[preset.value] || 80);
            effort.value = 'normal';
        }
        if (webp && !lossless && webpPreset.value !== 'none') effort.value = 'normal';
        try {
            localStorage.setItem('asterodia-quality:' + qualityFormat, JSON.stringify({ ...qualityValue(), ...(webp ? { webpPreset: webpPreset.value } : {}) }));
        }
        catch { }
        createRetry = null;
        scheduleResources();
        if (contentStarted) syncPreview();
    }
    for (const el of [preset, quality, effort, compression, dither, webpPreset])
        el.addEventListener('change', syncQuality);
    const qualityHint = node('p', '', 'sbe-hint');
    bindText(qualityHint, () => translate('editor.preview.help'));
    qualityBox.append(qualityHint);
    advanced.append(node('p', () => translate('editor.qualityChangesDoNotAffectSizeFpsOrEdits'), 'sbe-hint'));
    advanced.append(node('p', () => translate('editor.theLatest8QualityPreviewsAreKeptTemporarily'), 'sbe-hint'));
    const sampleControls = node('div', undefined, 'sbe-sample-controls');
    exportPreview.append(sampleControls);
    const sample = button(() => translate('editor.preview.create'), async () => {
        if (previewActive()) return;
        previewSubmitting = true; previewError = ''; sync();
        try { await action(async () => {
            try { await submit(true); }
            catch (error) { previewError = error.message; throw error; }
        }); }
        finally { previewSubmitting = false; sync(); }
    }, sampleControls);
    const sampleStatus = node('div', undefined, 'sbe-sample-status');
    sampleStatus.setAttribute('role', 'status'); sampleStatus.setAttribute('aria-live', 'polite');
    const sampleProgress = node('progress'); sampleProgress.max = 100;
    bindAttribute(sampleProgress, 'aria-label', () => translate('editor.preview.progress'));
    const sampleMessage = node('p', '', 'sbe-hint');
    sampleStatus.append(sampleProgress, sampleMessage); sampleControls.append(sampleStatus);
    const sampleResult = node('div', undefined, 'sbe-result sbe-sample-result');
    playerViewport.append(sampleResult);
    const stalePreview = node('p', () => translate('editor.preview.stale'), 'sbe-warning');
    sampleControls.append(stalePreview); stalePreview.hidden = true;
    let shownPreview = '';
    function previewSignature() {
        if (!session) return '';
        const value = payload(); delete value.sessionId;
        return JSON.stringify({ ...value, deleted: deleted.ranges });
    }
    function syncPreview() {
        const job = currentPreview(), waiting = previewSubmitting || job?.state === 'pending';
        const failed = previewError || job && ['failed', 'cancelled', 'interrupted', 'released'].includes(job.state);
        bindText(sample, () => translate(previewActive() ? waiting ? 'editor.preview.waiting' : 'editor.preview.running' : failed ? 'editor.preview.retry' : job?.state === 'completed' ? 'editor.preview.again' : 'editor.preview.create'));
        sampleStatus.hidden = !job && !previewSubmitting && !previewError;
        sampleProgress.hidden = Boolean(failed);
        const percent = Math.round(clamp(Number(job?.progress) || 0, 0, 100));
        if (waiting || !job) sampleProgress.removeAttribute('value');
        else sampleProgress.value = job.state === 'completed' ? 100 : percent;
        bindText(sampleMessage, () => previewError ? translateMessage(previewError) : failed ? translate('editor.preview.failed', { reason: translateMessage(job.error || labels[job.state] || job.state) }) : waiting ? translate('editor.preview.waiting') : job?.state === 'completed' ? translate('editor.preview.completed') : translate('editor.preview.percent', { percent }));
        const id = job?.state === 'completed' && job.preview ? job.id : '';
        const stale = Boolean(id && previewSignatures.get(id) !== previewSignature());
        stalePreview.hidden = !stale;
        actualMode.hidden = !exportDialog.open || !id;
        if (id && id !== previousPreview && exportDialog.open && !stale) {
            actualPreview = true; stopPlayback(); source?.pause();
        }
        previousPreview = id;
        if (!id) actualPreview = false;
        if (shownPreview !== id) {
            shownPreview = id; sampleResult.replaceChildren();
            if (id) {
                const image = node('img'); image.src = resultURL(id);
                bindAttribute(image, 'alt', () => translate('editor.actualQualityPreview'));
                sampleResult.append(image);
            }
        }
        sampleResult.hidden = !actualPreview;
        syncPlayer();
    }
    const resourceBox = node('section', undefined, 'sbe-resource-strip');
    resourceBox.setAttribute('aria-label', 'CPU / RAM');
    exportFooter.prepend(resourceBox);
    resourceBox.hidden = !api.resources;
    function resourceMeter(name, labelKey, className) {
        const item = node('div', undefined, 'sbe-resource-meter ' + className);
        const meter = node('meter');
        meter.min = 0; meter.max = 1; meter.low = .75; meter.high = .9; meter.optimum = 0;
        bindAttribute(meter, 'aria-label', () => translate(labelKey));
        const value = node('span', undefined, 'sbe-resource-reading');
        item.append(node('span', name, 'sbe-resource-name'), meter, value);
        resourceBox.append(item);
        function update(known, percent = 0, read = () => '') {
            item.classList.toggle('is-unknown', !known);
            meter.hidden = !known;
            if (known) meter.value = Math.max(0, Math.min(1, percent / 100));
            else meter.removeAttribute('value');
            bindText(value, known ? read : () => translate('editor.unavailable'));
            bindAttribute(meter, 'aria-valuetext', () => known ? `${percent.toFixed(1)}%` : translate('editor.unavailable'));
        }
        update(false);
        return { update };
    }
    const cpuMeter = resourceMeter('CPU', 'editor.resources.cpuUsage', 'sbe-resource-cpu');
    const ramMeter = resourceMeter('RAM', 'editor.resources.ramUsage', 'sbe-resource-memory');
    let resourceTimer, resourceReading = false, resourceLoaded = false, resourceSerial = 0;
    const bytes = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(0) + ' MiB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KiB' : n + ' B';
    function scheduleResources() {
        clearTimeout(resourceTimer);
        if (!dead)
            resourceTimer = setTimeout(updateResources, 400);
    }
    function payload() {
        const timed = timeMode(session);
        const durations = timed ? {} : Object.fromEntries(Object.entries(frameDurations).filter(([n]) => retainsFrame(Number(n))));
        const format = session.options.quickVideo ? kind.value : session.options.kind === 'trim' ? 'trim' : kind.value === 'webp' ? 'webp' : 'gif';
        return {
            sessionId: session.id,
            kind: format,
            crop: appliedCrop || crop || { x: 0, y: 0, width: session.width, height: session.height },
            rangeStart: timed ? 0 : clipStart,
            rangeEnd: timed ? 0 : clipEnd,
            ...(timed ? { trimStart: frameTime(clipStart), trimEnd: frameTime(clipEnd) } : {}),
            ...(!timed && frameDurationMs ? { frameDurationMs } : {}),
            ...(Object.keys(durations).length ? { frameDurations: durations } : {}),
            ...(!timed && speedPercent !== 100 ? { speedPercent } : {}),
            ...(format !== 'trim' && !sameColor(color, defaultColor) ? { color } : {}),
            deleted: [], mute: mute.checked, quality: qualityValue(),
        };
    }
    async function updateResources() {
        if (dead || !session || session.localQuick || session.state !== 'ready' || !api.resources || resourceReading)
            return;
        resourceReading = true;
        resourceBox.hidden = false;
        const serial = ++resourceSerial;
        try {
            const r = await unwrap(api.resources({ ...payload(), ...outputControls.request() }));
            if (dead || serial !== resourceSerial)
                return;
            const cpuKnown = r.cpuKnown && Number.isFinite(r.cpuPercent) && r.cpuPercent >= 0 && r.cpuPercent <= 100;
            cpuMeter.update(cpuKnown, r.cpuPercent, () => `${r.cpuPercent.toFixed(1)}%`);
            const memoryKnown = r.memoryKnown && Number.isFinite(r.totalRam) && r.totalRam > 0 && Number.isFinite(r.availableRam) && r.availableRam >= 0 && r.availableRam <= r.totalRam;
            const used = r.totalRam - r.availableRam;
            ramMeter.update(memoryKnown, used / r.totalRam * 100, () => `${bytes(used)} / ${bytes(r.totalRam)}`);
            resourceLoaded = true;
        }
        catch {
            if (!dead && serial === resourceSerial) {
                cpuMeter.update(false); ramMeter.update(false); resourceLoaded = true;
            }
        }
        finally {
            resourceReading = false;
        }
    }
    async function submit(preview) {
        if (!session || session.state !== 'ready')
            return;
        if ((session.options.quickVideo ? kind.value : session.options.kind) !== 'trim' && JSON.stringify(crop) !== JSON.stringify(appliedCrop))
            throw new Error(translate("editor.applyTheUpdatedCropToAllFramesBeforeSaving"));
        const quick = session.options.quickVideo;
        const signature = preview ? previewSignature() : '';
        const value = { ...payload(), ...outputControls.request(preview), preview, previewStart: preview && !quick ? nextRetained(current) : 0 };
        if (preview && quick) {
            value.trimStart = clamp(source?.currentTime ?? value.trimStart, value.trimStart, Math.max(value.trimStart, value.trimEnd-2));
            value.trimEnd = Math.min(value.trimEnd, value.trimStart+2);
        }
        if (session.localQuick) {
            const localSession = session;
            if (!quickPrepareRetry) quickPrepareRetry = crypto.randomUUID();
            let prepared = await unwrap(api.prepare({ requestId: quickPrepareRetry, fileId: file.id, quickVideo: true, fullSource: true, start: 0, end: 0, fps: 1000, width: 0, kind: 'gif' }));
            while (['pending', 'preparing'].includes(prepared.state)) {
                if (dead || session !== localSession) return;
                await new Promise(resolve => setTimeout(resolve, 150));
                prepared = api.getSession ? await unwrap(api.getSession({id: prepared.id})) : (await unwrap(api.list())).sessions.find(item => item.id === prepared.id) || prepared;
            }
            if (prepared.state !== 'ready') throw new Error(prepared.error || translate("editor.couldNotReadOriginalVideoInformation"));
            if (dead || session !== localSession) return;
            quickPrepareRetry = null;
            const previous = session;
            session = prepared;
            if (session.width !== previous.width || session.height !== previous.height) {
                crop = appliedCrop = { x: 0, y: 0, width: session.width, height: session.height };
                throw new Error(translate("editor.originalDimensionsCheckedAgainReviewTheCropAreaBefore"));
            }
            value.sessionId = prepared.id;
            if (previewJobs.has(localSession.id)) { previewJobs.set(prepared.id, previewJobs.get(localSession.id)); previewJobs.delete(localSession.id); }
            persist();
        }
        const key = JSON.stringify({ value, ranges: deleted.ranges });
        if (!createRetry || createRetry.key !== key)
            createRetry = { key, id: crypto.randomUUID(), selectionId: crypto.randomUUID() };
        const pending = createRetry;
        if (!quick && api.selection) {
            const ranges = deleted.ranges;
            for (let offset = 0; offset < ranges.length || offset === 0; offset += 256) {
                await unwrap(api.selection({ id: pending.selectionId, sessionId: session.id, offset, ranges: ranges.slice(offset, offset + 256), final: offset + 256 >= ranges.length }));
            }
            value.selectionId = pending.selectionId;
        }
        else if (!quick) { // Legacy adapters only have bounded cached sessions.
            value.deleted = keptFrames(session.frameCount, []).filter(n => deleted.has(n));
        }
        const job = await unwrap(api.create({ ...value, requestId: pending.id }));
        if (dead)
            return;
        if (createRetry === pending)
            createRetry = null;
        selectedJob = job.id;
        if (preview) {
            previewJobs.set(value.sessionId, { ...job, preview: true, state: job.state || 'pending' });
            // Preparing a local video changes only the server session identity.
            previewSignatures.set(job.id, signature);
        } else exportJobs.set(value.sessionId, { ...job, state: job.state || 'pending' });
        report(preview ? translate("editor.qualityCheckQueuedConvertsUpTo2SecondsWithout") : translate("editor.saveJobQueuedProcessingContinuesOnThePcIf"));
        await refresh();
    }
    const outputControls = mountOutputControls(exportOptions, { api, chooseDirectory: options.chooseOutputDirectory, onChange: changed => { if (changed) createRetry = null; sync(); } });
    exportOptions.prepend(node('p', () => translate('editor.export.help'), 'sbe-hint'));
    const openSave = button(() => translate('editor.export.open'), () => openExport(), headingActions, 'sbe-primary sbe-open-export');
    const cropSaveNotice = node('div', undefined, 'sbe-save-crop-notice');
    cropSaveNotice.id = 'sbe-crop-pending-' + crypto.randomUUID();
    cropSaveNotice.setAttribute('role', 'status'); cropSaveNotice.hidden = true;
    cropSaveNotice.append(node('span', () => translate('editor.crop.pending')));
    const applyPendingCrop = button(() => translate('editor.applyCrop'), () => {
        applyCrop.click();
        (exportDialog.open ? save : openSave).focus({ preventScroll: true });
    }, cropSaveNotice);
    headingActions.insertBefore(cropSaveNotice, openSave);
    button(() => translate('editor.export.back'), () => closeExport(), exportActions);
    const save = button(() => translate('editor.saveGif'), async () => {
        if (exportActive() || busy || !exportDialog.open) return;
        exportSubmitting = true; exportError = ''; exportNotice.hidden = true;
        try {
            await action(async () => {
                try { await submit(false); }
                catch (error) { exportError = error.message; throw error; }
            });
        } finally { exportSubmitting = false; if (!dead) sync(); }
    }, exportActions, 'sbe-primary sbe-export-save');
    const exportStatus = node('div', undefined, 'sbe-export-status');
    exportStatus.setAttribute('role', 'status'); exportStatus.setAttribute('aria-live', 'polite');
    const exportProgress = node('progress'); exportProgress.max = 100;
    bindAttribute(exportProgress, 'aria-label', () => translate('editor.export.progress'));
    const exportMessage = node('p', '', 'sbe-hint');
    exportStatus.append(exportProgress, exportMessage);
    exportFooter.append(exportStatus, exportNotice);
    const viewSaved = button(() => translate('editor.viewResult'), () => {
        selectedJob = currentExport()?.id; closeExport(); selectTab('jobs'); renderResult();
    }, exportActions);
    function syncExport() {
        const job = currentExport(), waiting = exportSubmitting || job?.state === 'pending';
        const completed = !exportSubmitting && job?.state === 'completed';
        const failed = !exportSubmitting && (exportError || job && !active(job.state) && job.state !== 'completed');
        const percent = clamp(Number(job?.progress) || 0, 0, 100);
        exportStatus.hidden = !job && !exportSubmitting && !exportError;
        exportProgress.hidden = Boolean(failed);
        if (waiting) exportProgress.removeAttribute('value');
        else exportProgress.value = job?.state === 'completed' ? 100 : Math.min(99, percent);
        bindText(exportMessage, () => exportError ? translateMessage(exportError) : failed ? translate('editor.export.failed', { reason: translateMessage(job.error || labels[job.state] || job.state) }) : waiting ? translate(exportSubmitting ? 'editor.export.preparing' : 'editor.export.waiting') : job?.state === 'completed' ? translate('editor.export.completed') : `${labels[job?.state] || translate('editor.export.running')} · ${Math.min(99, percent)}%`);
        viewSaved.hidden = exportSubmitting || job?.state !== 'completed' || !job.resultFileId;
        viewSaved.classList.toggle('sbe-primary', !viewSaved.hidden);
        save.classList.toggle('sbe-primary', viewSaved.hidden);
        bindText(save, () => exportActive() ? translate(waiting ? exportSubmitting ? 'editor.export.preparing' : 'editor.export.waiting' : 'editor.export.running') : completed ? translate('editor.export.again') : kind.value === 'webp' ? translate('editor.saveWebp') : kind.value === 'trim' ? translate('editor.saveTrimmedVideo') : translate('editor.saveGif'));
    }
    function syncPlayer() {
        const ready = session?.state === 'ready', timed = ready && timeMode(session);
        const trim = (session?.options.quickVideo ? kind.value : session?.options.kind) === 'trim';
        const editing = playerMode === 'edit' && !exportDialog.open;
        const canCrop = ready && !trim && (!timed || quickCrop);
        playerModes.hidden = !ready || trim;
        editMode.hidden = exportDialog.open;
        editMode.setAttribute('aria-pressed', String(editing && !actualPreview));
        resultMode.setAttribute('aria-pressed', String(playerMode === 'result' && !actualPreview));
        actualMode.setAttribute('aria-pressed', String(actualPreview));
        stage.hidden = !canCrop || !editing || actualPreview;
        cropSurface.hidden = stage.hidden;
        applyCrop.hidden = !canCrop || actualPreview || exportDialog.open;
        previewCanvas.hidden = !ready || trim || playerMode !== 'result' || actualPreview;
        sampleResult.hidden = !actualPreview;
        if (source) {
            source.controls = !ready;
            source.hidden = actualPreview || session && session.fileId !== file?.id || ready && !trim && (!timed || playerMode === 'result' || quickCrop);
        }
        frameActions.hidden = !ready || actualPreview || Boolean(timed && !source);
        previousFrame.hidden = nextFrame.hidden = Boolean(timed);
        colorControls.hidden = !ready || trim || exportDialog.open || Boolean(timed && !source);
        if (colorControls.hidden || currentTab !== 'edit') showingBeforeColor = false;
        syncColorControls();
        play.disabled = !ready;
        if (timed) {
            clipControl.update();
            bindText(position, () => formatEditTime(source?.currentTime || 0));
            if (session.options.quickVideo && playerMode === 'result' && !actualPreview) paintQuickPreview();
        }
    }
    const history = panels.drafts;
    history.append(node('h3', () => translate('editor.tabs.drafts')));
    panels.jobs.append(node('h3', () => translate('editor.tabs.jobs')));
    const sessionLimit = 20;
    const sessionCount = node('p', '', 'sbe-hint');
    bindAttribute(sessionCount, 'aria-label', () => translate("editor.editingDraftRetentionCount"));
    const jobCount = node('p', '', 'sbe-hint');
    bindAttribute(jobCount, 'aria-label', () => translate("editor.jobHistoryRetentionCount"));
    const sessionLimitHint = node('p', () => (translate("editor.theLatest20DraftsAnd20JobHistoryEntries")), 'sbe-hint');
    history.append(sessionCount, sessionLimitHint);
    panels.jobs.append(jobCount);
    button(() => (translate("editor.refreshList")), () => refresh(), history);
    button(() => (translate("editor.refreshList")), () => refresh(), panels.jobs);
    const sessionList = node('div'), jobList = node('div'), resultBox = node('div', undefined, 'sbe-result');
    history.append(sessionList); panels.jobs.append(jobList, resultBox);
    function useSession(value) {
        if (value.id !== session?.id) { previewError = ''; exportError = ''; preciseError = ''; actualPreview = false; playerMode = 'edit'; }
        if (!file && value.id !== session?.id) formatSelected = value.options.kind === 'trim';
        stopFrameDrag(); anchor = null; frameSelectionBase.clear();
        const sourceStart = +start.value, sourceEnd = +end.value;
        paintedSession = null;
        stopPlayback();
        paintSerial++;
        pointer = null;
        magnifier.hidden = true;
        magnifierImage = null;
        cropMode = 'adjust';
        drawArea.setAttribute('aria-pressed', 'false');
        adjustArea.setAttribute('aria-pressed', 'true');
        session = value;
        current = 0;
        page = 0;
        selection.clear();
        imageCache.clear();
        frameTimes.clear();
        timingRequests.clear();
        frameDelays.clear();
        restoreFrameTiming({});
        restoreColor();
        bulkDuration.value = '';
        navTarget = 0;
        deleted = new FrameRanges();
        undo = [];
        redo = [];
        crop = value.width ? { x: 0, y: 0, width: value.width, height: value.height } : null;
        appliedCrop = crop ? { ...crop } : null;
        clipStart = 0;
        clipEnd = editableCount(value);
        if (value.state === 'ready' && value.options.quickVideo) {
            clipStart = clamp(Math.round((sourceStart-value.options.start)*1000), 0, editableCount(value)-1);
            clipEnd = clamp(Math.round((sourceEnd-value.options.start)*1000), clipStart+1, editableCount(value));
        }
        if (value.state === 'ready' && value.options.kind !== 'trim') {
            try {
                const draft = JSON.parse(readPreference(storageKey()) || 'null');
                if (draft && draft.crop && Array.isArray(draft.deleted)) {
                    crop = boundedCrop(draft.crop, value.width, value.height);
                    appliedCrop = boundedCrop(draft.appliedCrop || draft.crop, value.width, value.height);
                    clipStart = clamp(draft.clipStart || 0, 0, editableCount(value) - 1);
                    clipEnd = clamp(draft.clipEnd || editableCount(value), clipStart + 1, editableCount(value));
                    deleted = validRanges(draft.deleted);
                    restoreFrameTiming(draft);
                    restoreColor(draft.color);
                    bulkDuration.value = frameDurationMs || '';
                    if (deleted.length >= value.frameCount)
                        deleted.delete(value.frameCount - 1);
                    undo = Array.isArray(draft.undo) ? draft.undo.filter(validSnapshot).slice(-50) : [];
                    redo = Array.isArray(draft.redo) ? draft.redo.filter(validSnapshot).slice(-50) : [];
                }
            }
            catch { /* Corrupt local drafts never change the immutable server frames. */ }
        }
        if (value.state === 'ready' && preciseEdits?.sessionId === value.id) {
            crop = boundedCrop(preciseEdits.crop, value.width, value.height);
            appliedCrop = boundedCrop(preciseEdits.appliedCrop, value.width, value.height);
            restoreColor(preciseEdits.color);
            preciseEdits = null;
            persist();
        }
        bindText(title, () => value.title + translate("editor.edit"));
        bindText(sourceTitle, () => value.title);
        if (value.options.kind === 'trim')
            kind.value = 'trim';
        else if (kind.value === 'trim' && !value.options.quickVideo)
            kind.value = 'gif';
        if (kind.value !== 'trim' && !sameColor(color, defaultColor)) playerMode = 'result';
        loadQuality();
        if (value.state === 'ready' && (value.options.nativeGIF || value.options.nativeVideo || value.options.nativeWebP)) {
            void requestTiming(0);
            void requestTiming(value.frameCount - 1);
        }
        if (value.state === 'ready')
            report(value.options.quickVideo ? translate('editor.selectTheRangeToKeepAndSaveOnlyThe') : value.options.kind === 'trim' ? translate('editor.videoReadyCheckTheRangeAndAudioOptionsBefore') : '');
        sync();
    }
    function validSnapshot(value) { return value && value.crop && Array.isArray(value.deleted); }
    function validRanges(value) { const r = new FrameRanges(value); r.ranges = r.ranges.filter(v => v.first < session.frameCount).map(v => ({ ...v, last: Math.min(v.last, session.frameCount - 1) })); return r; }
    const pages = new Map(), readyPages = new Map();
    const pageSize = () => session?.options.framePageSize === frameBatchSize ? frameBatchSize : 48;
    async function ensurePage(n, { prefetch = false, valid = () => true } = {}) {
        if (session.renderVersion !== 2 || !api.frames)
            return;
        const id = session.id, offset = Math.floor(n / pageSize()) * pageSize(), key = id + ':' + offset;
        if (Date.now() - (readyPages.get(key) ?? -Infinity) < 30000) return;
        if (pages.has(key)) {
            const entry = pages.get(key);
            if (!prefetch) entry.valid = valid;
            if (!prefetch && entry.prefetch) {
                entry.prefetch = false;
                void unwrap(api.frames({ id, offset })).catch(() => {});
            }
            return entry.promise;
        }
        const entry = { prefetch, valid, promise: null };
        const pending = (async () => {
            let p = await unwrap(api.frameStatus({ id, offset }));
            if (dead || session?.id !== id || !entry.valid()) throw new Error('Frame request superseded');
            if (p.state === 'missing')
                p = await unwrap(api.frames({ id, offset, ...(entry.prefetch ? { prefetch: true } : {}) }));
            while (['pending', 'running'].includes(p.state)) {
                if (dead || session?.id !== id || !entry.valid())
                    throw new Error(translate("editor.theEditingViewHasChanged"));
                await new Promise(resolve => setTimeout(resolve, 600));
                p = await unwrap(api.frameStatus({ id, offset }));
            }
            if (dead || session?.id !== id || !entry.valid()) throw new Error('Frame request superseded');
            if ((session?.options.nativeGIF || session?.options.nativeVideo || session?.options.nativeWebP) && !p.times?.length)
                throw new Error(translate("editor.couldNotReadOriginalFrameTimingPrepareTheEditing"));
            cacheTiming(p);
            if (session?.id === id) {
                clipControl.update(current);
                bindText(position, () => framePosition(current));
            }
            if (p.state !== 'ready')
                throw new Error(p.error || translate("editor.framePreparationFailedReopenThePageToRetry"));
            readyPages.delete(key); readyPages.set(key, Date.now());
            if (readyPages.size > 24) readyPages.delete(readyPages.keys().next().value);
        })();
        entry.promise = pending; pages.set(key, entry);
        try {
            await pending;
        }
        finally {
            if (pages.get(key) === entry) pages.delete(key);
        }
    }
    async function frameImage(n, options = {}) {
        const id = session.id, key = id + ':' + n;
        if (imageCache.has(key)) {
            const entry = imageCache.get(key);
            if (!entry.resolved && entry.options.valid && !entry.options.valid()) imageCache.delete(key);
            else {
                if (!options.prefetch && entry.options.prefetch) {
                    entry.options.prefetch = false; entry.options.valid = options.valid || (() => true);
                    void ensurePage(n, options).catch(() => {});
                }
                imageCache.delete(key); imageCache.set(key, entry); return entry.promise;
            }
        }
        const entry = { options, promise: null, resolved: false };
        const promise = (async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                await ensurePage(n, options);
                if (dead || session?.id !== id || options.valid && !options.valid()) throw new Error('Frame request superseded');
                try {
                    const image = await new Promise((resolve, reject) => {
                        const img = new Image();
                        img.onload = async () => { try { if (img.decode) await img.decode(); resolve(img); } catch (error) { reject(error); } };
                        img.onerror = () => reject(new Error(translate('editor.frameLoadingFailed'))); img.src = frameURL(id, n);
                    });
                    entry.resolved = true; return image;
                } catch (error) {
                    readyPages.delete(id + ':' + Math.floor(n / pageSize()) * pageSize());
                    if (attempt || session?.renderVersion !== 2 || !api.frames) throw error;
                }
            }
        })();
        entry.promise = promise; imageCache.set(key, entry);
        if (imageCache.size > imageBufferSize)
            imageCache.delete(imageCache.keys().next().value);
        try {
            return await promise;
        }
        catch (e) {
            if (imageCache.get(key) === entry) imageCache.delete(key);
            throw e;
        }
    }
    function prepareAhead(n) {
        if (!session || timeMode(session) || session.state !== 'ready') return;
        const id = session.id, version = lookAheadVersion;
        const valid = () => !dead && session?.id === id && lookAheadVersion === version;
        const warm = async first => {
            let frame = deleted.next(Math.max(clipStart, first), clipEnd);
            for (let count = 0; count < 4 && frame !== undefined && frame !== null && valid(); count++) {
                await frameImage(frame, { prefetch: true, valid });
                frame = deleted.next(frame + 1, clipEnd);
            }
        };
        void warm(n + 1).catch(() => {});
        const base = Math.floor(n / frameBatchSize) * frameBatchSize;
        if (n < base + frameBatchSize / 2 || !api.frames || session.renderVersion !== 2) return;
        const first = deleted.next(base + frameBatchSize, clipEnd);
        if (first === undefined || first === null) return;
        const target = Math.floor(first / frameBatchSize) * frameBatchSize;
        if (aheadPage?.id === id && aheadPage.target === target && aheadPage.version === version) return;
        const task = { id, target, version }; aheadPage = task;
        void (async () => {
            const limit = Math.min(clipEnd, target + frameBatchSize);
            for (let offset = target; offset < limit && valid(); offset += pageSize()) {
                const retained = deleted.next(Math.max(offset, clipStart), Math.min(offset + pageSize(), limit));
                if (retained !== undefined && retained !== null) await ensurePage(retained, { prefetch: true, valid });
            }
        })().catch(() => { if (aheadPage === task) aheadPage = null; });
    }
    function drawPreview(img) {
        if (!appliedCrop)
            return;
        const crop = appliedCrop;
        lastPreview = { sessionId: session.id, image: img };
        const size = fitCanvas(previewCanvas, crop.width, crop.height);
        const density = view.devicePixelRatio || 1;
        const scale = Math.min(1, (img.width || session.width) / session.width, (img.height || session.height) / session.height, size.width * density / crop.width, size.height * density / crop.height);
        previewCanvas.width = Math.max(1, Math.round(crop.width * scale));
        previewCanvas.height = Math.max(1, Math.round(crop.height * scale));
        const ctx = previewCanvas.getContext('2d');
        ctx.drawImage(img, crop.x * (img.width || session.width) / session.width, crop.y * (img.height || session.height) / session.height, crop.width * (img.width || session.width) / session.width, crop.height * (img.height || session.height) / session.height, 0, 0, previewCanvas.width, previewCanvas.height);
    }
    async function paint() {
        if (!session || session.state !== 'ready' || session.options.kind === 'trim')
            return;
        if (session.options.quickVideo && (!quickCrop || !source || source.readyState < 2)) return;
        const serial = ++paintSerial, viewVersion = lookAheadVersion;
        try {
            const img = session.options.quickVideo ? source : await frameImage(current, { valid: () => !dead && viewVersion === lookAheadVersion });
            if (dead || serial !== paintSerial)
                return;
            magnifierImage = { sessionId: session.id, image: img };
            stage.width = img.width || Math.min(480, session.width);
            stage.height = img.height || Math.round(stage.width * session.height / session.width);
            fitCanvas(stage, session.width, session.height);
            const ctx = stage.getContext('2d'), sx = stage.width / session.width, sy = stage.height / session.height;
            ctx.clearRect(0, 0, stage.width, stage.height);
            ctx.drawImage(img, 0, 0, stage.width, stage.height);
            paintedSession = session.id;
            if (source) source.hidden = !session.options.quickVideo || quickCrop || playerMode === 'result';
            const x = crop.x * sx, y = crop.y * sy, w = crop.width * sx, h = crop.height * sy;
            ctx.fillStyle = '#0009';
            ctx.beginPath();
            ctx.rect(0, 0, stage.width, stage.height);
            ctx.rect(x, y, w, h);
            ctx.fill('evenodd');
            ctx.strokeStyle = '#7ee7d3';
            ctx.lineWidth = 2;
            ctx.strokeRect(x, y, w, h);
            ctx.fillStyle = '#7ee7d3';
            for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y], [x + w / 2, y + h], [x, y + h / 2], [x + w, y + h / 2]])
                ctx.fillRect(hx - 4, hy - 4, 8, 8);
            if (!playing)
                drawPreview(img);
            prepareAhead(current);
            drawMagnifier();
        }
        catch {
            if (!dead && serial === paintSerial && viewVersion === lookAheadVersion)
                report(translate("editor.couldNotLoadFramesCheckEditingDataAndThe"), true);
        }
    }
    function cacheTiming(p) {
        if (!p?.times)
            return;
        for (let i = 0; i < p.times.length; i++) {
            frameTimes.set(p.offset + i, p.times[i]);
            frameDelays.set(p.offset + i, p.durations[i]);
        }
        syncSummary();
        renderFrames();
    }
    const timingRequests = new Map();
    async function requestTiming(n) {
        if (!(session?.options.nativeGIF || session?.options.nativeVideo || session?.options.nativeWebP) || !api.frameStatus || n >= session.frameCount || frameTimes.has(n))
            return;
        const id = session.id;
        const key = id + ':' + Math.floor(n / pageSize());
        if (timingRequests.has(key)) return;
        const token = {}; timingRequests.set(key, token);
        try {
            const p = await unwrap(api.frameStatus({ id, offset: n }));
            if (session?.id !== id || dead)
                return;
            cacheTiming(p);
            clipControl.update(current);
            bindText(position, () => framePosition(current));
        }
        catch { }
        finally { if (timingRequests.get(key) === token) timingRequests.delete(key); }
    }
    function editableCount(v) { return timeMode(v) ? Math.max(1, Math.ceil((v.options.end - v.options.start) * 1000)) : v?.frameCount || 1; }
    function frameTime(n) {
        if (!session)
            return 0;
        if (timeMode(session))
            return Math.min(session.options.end, session.options.start + n / 1000);
        if (n === session.frameCount)
            return session.options.end;
        if (session.options.nativeGIF || session.options.nativeVideo || session.options.nativeWebP)
            return frameTimes.get(n) ?? null;
        return session.options.start + n / session.options.fps;
    }
    function originalFrameDuration(n) {
        if (session.options.nativeGIF || session.options.nativeVideo || session.options.nativeWebP) {
            const delay = frameDelays.get(n);
            return Number.isFinite(delay) ? delay * 1000 : null;
        }
        return 1000 / session.options.fps;
    }
    function roundedFrameDuration(ms) {
        const unit = kind.value === 'gif' ? 10 : 1;
        return Math.round(ms / unit) * unit;
    }
    function scaledFrameDuration(ms) { return ms * 100 / speedPercent; }
    function outputFrameDuration(ms) { return Math.max(kind.value === 'gif' ? 10 : 1, roundedFrameDuration(scaledFrameDuration(ms))); }
    function retainsFrame(n) { return n >= clipStart && n < clipEnd && !deleted.has(n); }
    function frameDurationValue(n) {
        const ms = (frameDurations[n] ?? frameDurationMs) || originalFrameDuration(n);
        return ms === null ? '' : String(Number(ms.toFixed(2)));
    }
    function frameLabel(n) { const t = frameTime(n); return t === null ? translate("editor.frame", { frame: n + 1 }) : formatEditTime(t); }
    function framePosition(n) { return translate("editor.frames.position", { current: n + 1, total: session.frameCount, time: frameLabel(n), deletedLabel: deleted.has(n) ? translate("editor.deletedFrame") : '' }); }
    function nextRetained(n) { const first = deleted.next(Math.max(clipStart, n), clipEnd); return first ?? deleted.next(clipStart, clipEnd); }
    function seekFrame(n, reveal = true) {
        if (!session)
            return;
        stopPlayback();
        current = clamp(n, 0, session.frameCount - 1);
        page = Math.floor(current / frameBatchSize);
        navTarget = reveal ? current : null;
        const time = frameTime(current);
        if (source && time !== null) {
            source.pause();
            try {
                source.currentTime = time;
            }
            catch { }
        }
        sync();
    }
    const rowHeight = 44, maxScrollHeight = 8000000;
    let frameGridKey = '';
    function selectedFrameRange(first, last, base = new FrameRanges()) {
        const value = new FrameRanges([...base.ranges, { first: Math.min(first, last), last: Math.max(first, last) }]);
        for (const removed of deleted.ranges) value.removeRange(removed.first, removed.last);
        return value;
    }
    function selectFrame(n, event, toggle = false) {
        if (suppressFrameClick) { event.preventDefault(); return; }
        if (dead || busy || !session || session.state !== 'ready' || timeMode(session)) return;
        if (deleted.has(n)) { if (!toggle) seekFrame(n, false); return; }
        const additive = event.ctrlKey || event.metaKey;
        if (event.shiftKey) {
            if (anchor === null) anchor = current;
            selection = selectedFrameRange(anchor, n, additive ? frameSelectionBase : new FrameRanges());
        } else {
            selection = new FrameRanges(additive || toggle ? selection.ranges : []);
            if ((additive || toggle) && selection.has(n)) selection.delete(n); else selection.add(n);
            anchor = n; frameSelectionBase = new FrameRanges(selection.ranges);
        }
        seekFrame(n, false);
    }
    function frameIndexAt(clientY) {
        const rect = grid.getBoundingClientRect(), y = clientY - rect.top;
        if (session.frameCount * rowHeight <= maxScrollHeight) return clamp(Math.floor((grid.scrollTop + y) / rowHeight), 0, session.frameCount - 1);
        const first = clamp(grid.scrollTop / Math.max(1, maxScrollHeight - (grid.clientHeight || 320)) * Math.max(0, session.frameCount - Math.ceil((grid.clientHeight || 320) / rowHeight)), 0, session.frameCount - 1);
        return clamp(first + Math.floor(y / rowHeight), 0, session.frameCount - 1);
    }
    function updateFrameDrag() {
        if (!framePointer?.active || !session) return;
        framePointer.last = frameIndexAt(framePointer.y);
        selection = selectedFrameRange(framePointer.first, framePointer.last, framePointer.additive ? framePointer.base : new FrameRanges());
        renderFrames(); deleteButton.disabled = !selection.size;
    }
    function scrollFrames() {
        if (!framePointer?.active || dead) return;
        const rect = grid.getBoundingClientRect(), before = grid.scrollTop;
        if (framePointer.y < rect.top + 28) grid.scrollTop = Math.max(0, before - 14);
        else if (framePointer.y > rect.bottom - 28) grid.scrollTop = Math.min(Math.max(0, grid.scrollHeight - grid.clientHeight), before + 14);
        if (grid.scrollTop !== before) updateFrameDrag();
        frameScroll = view.requestAnimationFrame(scrollFrames);
    }
    function stopFrameDrag(cancel = false) {
        const previous = framePointer; framePointer = null;
        if (frameScroll !== null) view.cancelAnimationFrame(frameScroll);
        frameScroll = null;
        if (previous) { try { grid.releasePointerCapture(previous.id); } catch { } }
        if (cancel && previous?.active) { selection = previous.base; renderFrames(); deleteButton.disabled = !selection.size; }
    }
    grid.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.pointerType && event.pointerType !== 'mouse' || busy || !session || session.state !== 'ready' || timeMode(session)) return;
        if (event.target.closest('.sbe-frame-duration')) return;
        const tile = event.target.closest('.sbe-frame');
        if (!tile || deleted.has(+tile.dataset.frame)) return;
        framePointer = { id: event.pointerId, first: +tile.dataset.frame, last: +tile.dataset.frame, x: event.clientX, startY: event.clientY, y: event.clientY, active: false, additive: event.ctrlKey || event.metaKey, base: new FrameRanges(selection.ranges) };
    });
    function moveFramePointer(event) {
        if (!framePointer || event.pointerId !== framePointer.id) return;
        if (busy || dead) { stopFrameDrag(true); return; }
        framePointer.y = event.clientY;
        if (!framePointer.active) {
            if (Math.hypot(event.clientX - framePointer.x, event.clientY - framePointer.startY) < 5) return;
            framePointer.active = true; grid.setPointerCapture?.(event.pointerId); stopPlayback();
            frameScroll = view.requestAnimationFrame(scrollFrames);
        }
        event.preventDefault(); updateFrameDrag();
    }
    function finishFramePointer(event) {
        if (!framePointer || event.pointerId !== framePointer.id) return;
        const previous = framePointer;
        if (previous.active) {
            previous.y = event.clientY; updateFrameDrag();
            suppressFrameClick = true; clearTimeout(frameClickTimer); frameClickTimer = setTimeout(() => { suppressFrameClick = false; }, 0);
            anchor = previous.first; frameSelectionBase = new FrameRanges(selection.ranges);
        }
        stopFrameDrag();
        if (previous.active) { seekFrame(previous.last, false); grid.focus({ preventScroll: true }); }
    }
    function cancelFramePointer(event) { if (!event || event.type === 'blur' || framePointer?.id === event.pointerId) stopFrameDrag(true); }
    view.addEventListener('pointermove', moveFramePointer, { passive: false }); view.addEventListener('pointerup', finishFramePointer);
    view.addEventListener('pointercancel', cancelFramePointer); view.addEventListener('blur', cancelFramePointer);
    grid.addEventListener('lostpointercapture', cancelFramePointer);
    grid.addEventListener('scroll', () => { clearTimeout(navTimer); navTimer = setTimeout(() => void renderFrames(), 20); });
    function navScrollFor(n) {
        const full = session.frameCount * rowHeight;
        if (full <= maxScrollHeight)
            return n * rowHeight;
        return n / Math.max(1, session.frameCount - 1) * (maxScrollHeight - (grid.clientHeight || 320));
    }
    function renderFrames() {
        if (!session || timeMode(session) || session.state !== 'ready')
            return;
        const count = session.frameCount, total = Math.min(count * rowHeight, maxScrollHeight), view = grid.clientHeight || 320;
        if (navTarget !== null) {
            grid.scrollTop = Math.max(0, navScrollFor(navTarget) - view / 2);
            navTarget = null;
        }
        const savedScroll = grid.scrollTop;
        const visibleFirst = clamp(count * rowHeight <= maxScrollHeight ? Math.floor(grid.scrollTop / rowHeight) : grid.scrollTop / Math.max(1, total - view) * Math.max(0, count - Math.ceil(view / rowHeight)), 0, Math.max(0, count - 1));
        // Overscan in small blocks so following playback does not rebuild 96 rows every frame.
        const first = Math.floor(visibleFirst / 16) * 16;
        page = Math.floor((visibleFirst + Math.ceil(view / (2 * rowHeight))) / frameBatchSize);
        const end = Math.min(count, first + frameBatchSize), key = session.id + '/' + first + '/' + count;
        if (frameGridKey !== key) {
            frameGridKey = key;
            grid.replaceChildren();
            const top = node('div');
            top.className = 'sbe-frame-spacer';
            top.style.height = Math.max(0, count * rowHeight <= maxScrollHeight ? first * rowHeight : savedScroll) + 'px';
            grid.append(top);
            for (let n = first; n < end; n++) {
                const tile = node('div', undefined, 'sbe-frame');
                tile.dataset.frame = String(n);
                const view = button(() => (translate("editor.frame", { frame: n + 1 })), event => { event.stopPropagation(); selectFrame(n, event); }, tile);
                bindAttribute(view, 'aria-label', () => translate("editor.viewFrame", { frame: n + 1 }));
                const check = node('input');
                check.type = 'checkbox';
                bindAttribute(check, 'aria-label', () => translate("editor.selectFrame", { frame: n + 1 }));
                bindAttribute(check, 'title', () => translate("editor.frameSelectionShiftClickRangeCtrlClickIndividual"));
                check.addEventListener('click', event => {
                    event.stopPropagation(); selectFrame(n, event, true);
                });
                tile.addEventListener('click', event => { if (!event.target.closest('button,input')) selectFrame(n, event); });
                tile.prepend(check);
                const durationLabel = node('label', undefined, 'sbe-frame-duration');
                const duration = node('input');
                duration.type = 'number'; duration.min = '1'; duration.max = String(maxFrameDurationMs); duration.step = '1';
                duration.placeholder = '–';
                bindAttribute(duration, 'aria-label', () => translate('editor.frameTiming.duration', { frame: n + 1 }));
                durationLabel.append(duration, node('span', 'ms'));
                durationLabel.addEventListener('click', event => event.stopPropagation());
                duration.addEventListener('focus', () => { if (playing) stopPlayback(); });
                duration.addEventListener('change', () => {
                    const ms = duration.valueAsNumber;
                    const blank = duration.value === '' && !duration.validity.badInput;
                    if (blank || validFrameDuration(ms)) {
                        const previous = frameDurations[n];
                        const next = blank || ms === frameDurationMs ? undefined : ms;
                        if (previous !== next) {
                            const before = snapshot();
                            frameDurations = { ...frameDurations };
                            if (next === undefined) delete frameDurations[n];
                            else frameDurations[n] = next;
                            remember(before);
                        }
                    } else {
                        report(translate('editor.frameTiming.invalid', { max: maxFrameDurationMs }), true);
                    }
                    duration.value = frameDurationValue(n);
                });
                duration.addEventListener('keydown', event => {
                    if (event.key === 'Enter' && !isComposing(event)) { event.preventDefault(); duration.blur(); }
                });
                tile.append(durationLabel);
                grid.append(tile);
            }
            const bottom = node('div');
            bottom.className = 'sbe-frame-spacer';
            bottom.style.height = Math.max(0, total - parseFloat(top.style.height) - (end - first) * rowHeight) + 'px';
            grid.append(bottom);
            grid.scrollTop = savedScroll;
        }
        for (const tile of grid.querySelectorAll('.sbe-frame')) {
            const n = +tile.dataset.frame, check = tile.querySelector('input[type=checkbox]'), button = tile.querySelector('button');
            const duration = tile.querySelector('.sbe-frame-duration input');
            tile.className = 'sbe-frame' + (deleted.has(n) ? ' is-deleted' : '') + (selection.has(n) ? ' is-selected' : '') + (n === current ? ' is-current' : '') + (n < clipStart || n >= clipEnd ? ' is-outside' : '');
            check.checked = selection.has(n);
            check.disabled = busy || deleted.has(n);
            button.disabled = busy;
            duration.disabled = busy || deleted.has(n);
            if (doc.activeElement !== duration) duration.value = frameDurationValue(n);
            if (n === current)
                button.setAttribute('aria-current', 'true');
            else
                button.removeAttribute('aria-current');
        }
        const visibleEnd = Math.min(end, visibleFirst + Math.ceil(view / rowHeight) + 1);
        for (let n = Math.floor(visibleFirst / pageSize()) * pageSize(); n < visibleEnd; n += pageSize()) void requestTiming(n);
        bindText(pageText, () => `${first + 1}–${end} / ${count}`);
        const selectionText = selection.size ? translate("editor.selectedPressDeleteToRemove", { count: selection.size }) : translate("editor.selectWithShiftCtrlClickOrDrag");
        if (frameSelectionCount.textContent !== selectionText) bindText(frameSelectionCount, () => selectionText);
        prevPage.disabled = first === 0;
        nextPage.disabled = end >= count;
    }
    function retainedCount() {
        if (!session)
            return 0;
        let n = clipEnd - clipStart;
        for (const r of deleted.ranges)
            n -= Math.max(0, Math.min(r.last, clipEnd - 1) - Math.max(r.first, clipStart) + 1);
        return n;
    }
    function originalRetainedDuration() {
        if (timeMode(session)) return frameTime(clipEnd) - frameTime(clipStart);
        if (!(session.options.nativeGIF || session.options.nativeVideo || session.options.nativeWebP)) return retainedCount() / session.options.fps;
        let duration = 0, first = clipStart, known = true;
        function span(a, b) {
            if (b <= a) return;
            const start = frameTime(a), end = frameTime(b);
            if (start === null || end === null) {
                known = false;
                if (start === null) void requestTiming(a);
                if (end === null) void requestTiming(b);
            } else duration += end - start;
        }
        for (const range of deleted.ranges) {
            if (range.last < first) continue;
            if (range.first >= clipEnd) break;
            span(first, Math.min(range.first, clipEnd));
            first = Math.max(first, range.last + 1);
        }
        span(first, clipEnd);
        return known ? Math.max(0, duration) : null;
    }
    function editedRetainedDuration() {
        if (timeMode(session)) return null;
        const overrides = Object.entries(frameDurations).filter(([n]) => retainsFrame(Number(n)));
        if (speedPercent === 100 && !frameDurationMs && !overrides.length) return null;
        const unchanged = retainedCount() - overrides.length;
        const explicit = overrides.reduce((sum, [, ms]) => sum + outputFrameDuration(ms), 0);
        if (!unchanged) return { seconds: explicit / 1000 };
        if (frameDurationMs) return { seconds: (explicit + unchanged * outputFrameDuration(frameDurationMs)) / 1000 };
        const original = originalRetainedDuration();
        let replaced = 0, known = original !== null;
        for (const [n] of overrides) {
            const duration = originalFrameDuration(Number(n));
            if (duration !== null) replaced += duration;
            else { known = false; void requestTiming(Number(n)); }
        }
        const sourceMs = scaledFrameDuration(Math.max(0, original * 1000 - replaced));
        return { seconds: known ? (explicit + roundedFrameDuration(sourceMs)) / 1000 : null };
    }
    function syncSummary() {
        if (!session) return;
        if (session.state !== 'ready') {
            exportTiming.hidden = true;
            bindText(summary, () => `${session.cancelling ? translate('gallery.cancelling') : labels[session.state] || session.state} · ${session.progress}%${session.error ? ' · ' + translateMessage(session.error) : ''}`);
            return;
        }
        const edited = editedRetainedDuration();
        const duration = edited ? edited.seconds : originalRetainedDuration();
        const durationLabel = () => duration === null ? translate('editor.summary.durationPending') : translate('editor.summary.duration', { seconds: duration.toFixed(edited && kind.value === 'webp' ? 3 : 2) });
        exportTiming.hidden = !edited;
        bindText(exportTiming, () => kind.value === 'gif' ? `${durationLabel()} · ${translate('editor.frameTiming.gifUnit')}` : durationLabel());
        const trim = (session.options.quickVideo ? kind.value : session.options.kind) === 'trim';
        const size = trim ? session : appliedCrop || crop || session;
        bindText(summary, () => [
            ...(!timeMode(session) ? [translate('editor.summary.frames', { count: retainedCount() })] : []),
            durationLabel(),
            `${size.width}×${size.height}px`,
        ].join(' · '));
    }
    function sync() {
        if (dead)
            return;
        scheduleLayout();
        const picking = !formatSelected && (Boolean(file) || Boolean(session));
        dialog.classList.toggle('is-picking-format', picking);
        formatChooser.hidden = !picking;
        tabs.hidden = picking;
        for (const name of ['edit', 'drafts', 'jobs']) {
            const selected = name === currentTab;
            tabButtons[name].setAttribute('aria-selected', String(selected));
            tabButtons[name].tabIndex = selected ? 0 : -1;
            panels[name].hidden = !selected;
        }
        bindText(tabButtons.jobs, () => {
            const count = jobs.filter(job => active(job.state)).length;
            return count ? translate('editor.tabs.jobsActive', { count }) : translate('editor.tabs.jobs');
        });
        syncPreview();
        syncExport();
        bindText(formatSource, () => file?.title || session?.title || '');
        editorBody.hidden = picking;
        shortcutsPanel.hidden = picking || shortcutsPanel.hidden;
        shortcutToggle.hidden = picking;
        formatBadge.hidden = !formatSelected;
        changeFormat.hidden = !formatSelected || Boolean(session?.options.kind === 'trim' && !session?.options.quickVideo);
        const canTrimSource = file && !sourceAnimation && session?.fileId === file.id && videoDuration() > 0
            && (source?.videoWidth || session.width) > 0 && (source?.videoHeight || session.height) > 0;
        trimChoice.hidden = sourceAnimation || Boolean(session && !session.options.quickVideo && !canTrimSource);
        trimChoice.disabled = busy || Boolean(session && active(session.state));
        returnToEditor.hidden = !openedEditor;
        bindText(formatBadge, () => kind.value === 'webp' ? 'WebP' : kind.value === 'trim' ? translate('editor.trimVideo') : 'GIF');
        bindAttribute(dialog, 'aria-label', () => picking ? translate('editor.format.choose') : translate('editor.launch'));
        fps.disabled = kind.value === 'trim' || sourceAnimation || !!(session?.options.nativeGIF || session?.options.nativeWebP);
        mute.disabled = kind.value !== 'trim';
        prepare.disabled = busy || !file || !formatSelected || Boolean(session && active(session.state));
        prepare.hidden = !sourceAnimation && kind.value === 'trim';
        workspace.hidden = !session;
        cropSaveNotice.hidden = true;
        clipControl.root.hidden = session?.state !== 'ready';
        const quick = !!session?.options.quickVideo;
        const frameEditing = session?.state === 'ready' && session.options.kind !== 'trim' && !quick;
        const trimMode = (quick ? kind.value : session?.options.kind ?? kind.value) === 'trim';
        const inlineRange = file && !sourceAnimation && !trimMode && (!session || quick) && videoDuration() > maxAutomaticVideoSeconds;
        loadSelectedFrames.hidden = rangeLoadHint.hidden = !inlineRange;
        loadSelectedFrames.disabled = busy || !(Number(end.value) > Number(start.value));
        prepare.classList.toggle('sbe-primary', !inlineRange);
        bindText(prepare, () => sourceAnimation ? translate('editor.loadFrames') : frameEditing ? translate('editor.precise.changeRange') : inlineRange ? translate('editor.precise.enterRange') : translate('editor.preciseFrameEditing'));
        const cropEditing = (frameEditing || quick && quickCrop && !trimMode) && playerMode === 'edit' && !exportDialog.open;
        const hasTools = frameEditing || quick && quickCrop && !trimMode;
        editTools.hidden = !hasTools || exportDialog.open;
        setup.classList.toggle('is-ready', session?.state === 'ready');
        frameSetup.hidden = !frameEditing;
        const setupParent = frameEditing ? frameSetup : panels.edit;
        if (setup.parentElement !== setupParent) {
            if (frameEditing) frameSetup.append(setup);
            else panels.edit.insertBefore(setup, workspace);
        }
        const sourceMatches = !session || session.fileId === file?.id;
        overview.hidden = !source || !api.overview || !sourceMatches || !!session && !timeMode(session);
        sourceSurface.hidden = false;
        if (source) {
            if ((cropEditing || !sourceMatches) && !source.paused) source.pause();
            source.hidden = !sourceMatches || cropEditing && paintedSession === session.id;
        }
        sourceActions.hidden = !source || !sourceMatches || !!session && !timeMode(session);
        cropSurface.hidden = !cropEditing;
        syncPlayer();
        cropPlaceholder.hidden = frameEditing || Boolean(source) && sourceMatches || trimMode;
        const framePanel = Boolean(preciseRequest || preciseError || session && session.options.kind !== 'trim' && !quick);
        frameAside.hidden = !framePanel || currentTab !== 'edit';
        editorBody.classList.toggle('has-frames', framePanel && currentTab === 'edit');
        framePreparation.hidden = frameEditing;
        grid.hidden = frameSelectionCount.hidden = paging.hidden = !frameEditing;
        bulkTiming.hidden = !frameEditing;
        bulkDuration.disabled = busy;
        frameSpeed.disabled = busy;
        frameSpeed.value = String(speedPercent);
        applyBulkDuration.disabled = busy || !validFrameDuration(bulkDuration.valueAsNumber);
        const frameError = preciseError || !preciseRequest && session?.error;
        framePreparationProgress.hidden = Boolean(frameError) || !preciseRequest && session && !active(session.state);
        if (preciseRequest || session?.state === 'pending') framePreparationProgress.removeAttribute('value');
        else framePreparationProgress.value = Number(session?.progress) || 0;
        bindText(framePreparationMessage, () => frameError ? translateMessage(frameError) : preciseRequest ? translate('editor.preparingFrames') : labels[session?.state] || translate('editor.preparingFrames'));
        frameShortcutGroup.hidden = !frameEditing;
        rangeShortcutGroup.hidden = !(session?.state === 'ready' || !setup.hidden && !sourceAnimation);
        bindText(shortcutMode, () => !session || session.state !== 'ready' ? translate("editor.shortcutsForTheCurrentModeAppearAfterEditingData") : frameEditing ? translate("editor.keyboardShortcutsForGifAndWebpFrameEditing") : translate("editor.videoTrimmingSupportsRangeHandleAndGeneralShortcuts"));
        sourceRange.root.hidden = !file || sourceAnimation || !!session || !!preciseRequest;
        sourceRange.update();
        if (!session) {
            save.disabled = true;
            openSave.disabled = true;
            sample.disabled = true;
            return;
        }
        const gif = quick ? kind.value !== 'trim' : session.options.kind !== 'trim', ready = session.state === 'ready';
        clipControl.root.hidden = !ready;
        sourceRange.root.hidden = true;
        gifWorkspace.hidden = !frameEditing;
        muteLabel.hidden = gif || !ready;
        mute.disabled = !ready;
        syncSummary();
        const cropPending = ready && gif && crop && JSON.stringify(crop) !== JSON.stringify(appliedCrop);
        cropSaveNotice.hidden = !cropPending || picking || currentTab !== 'edit' && !exportDialog.open;
        if (exportDialog.open) exportFooter.insertBefore(cropSaveNotice, exportStatus);
        else headingActions.insertBefore(cropSaveNotice, openSave);
        applyPendingCrop.disabled = busy || exportActive() || previewActive();
        applyCrop.classList.toggle('is-pending', Boolean(cropPending));
        qualityBox.hidden = !gif || !ready;
        sampleControls.hidden = !gif || !ready;
        sample.disabled = busy || !ready;
        if (ready && !resourceLoaded && api.resources)
            scheduleResources();
        openSave.disabled = busy || !ready || !formatSelected;
        save.disabled = openSave.disabled || exportActive() || cropPending || !outputControls.ready() || !quick && (kind.value === 'trim') !== (session.options.kind === 'trim');
        if (cropPending) save.setAttribute('aria-describedby', cropSaveNotice.id);
        else save.removeAttribute('aria-describedby');
        outputControls.setDisabled(busy || exportActive());
        sample.disabled = save.disabled || previewActive();
        const qualityBlocked = busy || exportActive() || previewActive();
        exportFormat.value = kind.value;
        exportFormat.disabled = qualityBlocked;
        exportFormat.querySelector('option[value=trim]').disabled = !quick && session.options.kind !== 'trim';
        for (const option of exportFormat.querySelectorAll('option:not([value=trim])')) option.disabled = !quick && session.options.kind === 'trim';
        preset.disabled = compression.disabled = dither.disabled = qualityBlocked;
        quality.disabled = qualityBlocked || preset.value !== 'custom';
        effort.disabled = qualityBlocked || preset.value !== 'custom' || kind.value === 'webp' && compression.value !== 'lossless' && webpPreset.value !== 'none';
        webpPreset.disabled = qualityBlocked || compression.value === 'lossless';
        resourceBox.hidden = !api.resources;
        clipControl.update();
        if (ready && quick) {
            start.value = String(frameTime(clipStart)); end.value = String(frameTime(clipEnd));
            bindText(applyCrop, () => translate("editor.applyCrop"));
            for (const key of Object.keys(cropInputs)) {
                cropInputs[key].max = String(key === 'x' || key === 'width' ? session.width : session.height);
                if (doc.activeElement !== cropInputs[key]) cropInputs[key].value = String(crop[key]);
            }
            bindText(cropState, () => JSON.stringify(crop) === JSON.stringify(appliedCrop) ? translate("editor.pxApplied", { width: appliedCrop.width, height: appliedCrop.height }) : translate("editor.afterChangingTheCropSelectApplyCrop"));
            if (quickCrop) void paint();
            return;
        }
        bindText(applyCrop, () => translate("editor.applyCropToAllFrames"));
        if (ready && gif) {
            if (!crop)
                crop = { x: 0, y: 0, width: session.width, height: session.height };
            for (const key of Object.keys(cropInputs)) {
                cropInputs[key].max = String(key === 'x' || key === 'width' ? session.width : session.height);
            }
            rangeFrom.max = rangeTo.max = String(session.frameCount);
            for (const key of Object.keys(cropInputs))
                if (doc.activeElement !== cropInputs[key])
                    cropInputs[key].value = String(crop[key]);
            bindText(position, () => framePosition(current));
            clipControl.update(current);
            bindText(cropState, () => JSON.stringify(crop) === JSON.stringify(appliedCrop) ? translate("editor.pxAppliedToAllFrames", { width: appliedCrop?.width, height: appliedCrop?.height }) : translate("editor.afterChangingTheCropApplyItToAllFrames"));
            previousFrame.disabled = current === 0;
            nextFrame.disabled = current === session.frameCount - 1;
            deleteButton.disabled = !selection.size;
            undoButton.disabled = !undo.length;
            redoButton.disabled = !redo.length;
            renderFrames();
            void paint();
        }
    }
    function point(event) { const rect = stage.getBoundingClientRect(); return { x: clamp((event.clientX - rect.left) / rect.width * session.width, 0, session.width), y: clamp((event.clientY - rect.top) / rect.height * session.height, 0, session.height) }; }
    function cropHit(p, rect) {
        const sx = rect.width / session.width, sy = rect.height / session.height;
        let mode = null, nearest = Infinity;
        // Corners take precedence over edges; both resize in either tool mode.
        for (const [x, hx] of [[crop.x, 'l'], [crop.x + crop.width, 'r']])
            for (const [y, hy] of [[crop.y, 't'], [crop.y + crop.height, 'b']]) {
                const distance = Math.hypot((p.x - x) * sx, (p.y - y) * sy);
                if (distance <= 16 && distance < nearest) { mode = hx + hy; nearest = distance; }
            }
        if (mode) return mode;
        const vertical = p.y >= crop.y && p.y <= crop.y + crop.height;
        const horizontal = p.x >= crop.x && p.x <= crop.x + crop.width;
        for (const [edge, distance] of [
            ['l', vertical ? Math.abs(p.x - crop.x) * sx : Infinity],
            ['r', vertical ? Math.abs(p.x - crop.x - crop.width) * sx : Infinity],
            ['t', horizontal ? Math.abs(p.y - crop.y) * sy : Infinity],
            ['b', horizontal ? Math.abs(p.y - crop.y - crop.height) * sy : Infinity],
        ]) if (distance <= 16 && distance < nearest) { mode = edge; nearest = distance; }
        if (mode) return mode;
        if (cropMode === 'draw') return 'draw';
        return p.x > crop.x && p.x < crop.x + crop.width && p.y > crop.y && p.y < crop.y + crop.height ? 'move' : null;
    }
    const cropCursor = mode => ({ lt: 'nwse-resize', rb: 'nwse-resize', rt: 'nesw-resize', lb: 'nesw-resize', l: 'ew-resize', r: 'ew-resize', t: 'ns-resize', b: 'ns-resize', move: 'move', draw: 'crosshair' }[mode] || 'default');
    stage.addEventListener('pointerdown', event => {
        if (!session || !crop || pointer || event.button !== 0)
            return;
        stopPlayback();
        const p = point(event), rect = stage.getBoundingClientRect();
        const mode = cropHit(p, rect);
        if (!mode) return;
        stage.style.cursor = cropCursor(mode);
        pointer = { id: event.pointerId, p, before: snapshot(), mode, clientX: event.clientX, clientY: event.clientY };
        stage.setPointerCapture(event.pointerId);
        drawMagnifier();
        event.preventDefault();
    });
    stage.addEventListener('pointermove', event => {
        if (!session || !crop) return;
        if (!pointer) { stage.style.cursor = cropCursor(cropHit(point(event), stage.getBoundingClientRect())); return; }
        if (pointer.id !== event.pointerId)
            return;
        pointer.clientX = event.clientX;
        pointer.clientY = event.clientY;
        const p = point(event), old = pointer.before.crop;
        if (pointer.mode === 'move')
            crop = boundedCrop({ ...old, x: old.x + p.x - pointer.p.x, y: old.y + p.y - pointer.p.y }, session.width, session.height);
        else if (pointer.mode === 'draw') {
            crop = boundedCrop({ x: Math.min(pointer.p.x, p.x), y: Math.min(pointer.p.y, p.y), width: Math.max(1, Math.abs(p.x - pointer.p.x)), height: Math.max(1, Math.abs(p.y - pointer.p.y)) }, session.width, session.height);
        } else {
            // Move only the grabbed edges, preserving their opposite sides and grab offset.
            const dx = p.x - pointer.p.x, dy = p.y - pointer.p.y;
            const left = pointer.mode.includes('l') ? clamp(old.x + dx, 0, session.width) : old.x;
            const right = pointer.mode.includes('r') ? clamp(old.x + old.width + dx, 0, session.width) : old.x + old.width;
            const top = pointer.mode.includes('t') ? clamp(old.y + dy, 0, session.height) : old.y;
            const bottom = pointer.mode.includes('b') ? clamp(old.y + old.height + dy, 0, session.height) : old.y + old.height;
            crop = boundedCrop({ x: Math.min(left, right), y: Math.min(top, bottom), width: Math.max(1, Math.abs(right - left)), height: Math.max(1, Math.abs(bottom - top)) }, session.width, session.height);
        }
        for (const key of Object.keys(cropInputs))
            cropInputs[key].value = String(crop[key]);
        drawMagnifier();
        void paint();
    });
    stage.addEventListener('pointerleave', () => { if (!pointer) stage.style.cursor = cropCursor(cropMode); });
    function finishPointer(event) {
        if (!pointer || pointer.id !== event.pointerId)
            return;
        const before = pointer.before;
        pointer = null;
        magnifier.hidden = true;
        if (JSON.stringify(before.crop) !== JSON.stringify(crop)) {
            cropMode = 'adjust';
            drawArea.setAttribute('aria-pressed', 'false');
            adjustArea.setAttribute('aria-pressed', 'true');
            remember(before);
        }
    }
    stage.addEventListener('pointerup', finishPointer);
    function cancelCropPointer(event) {
        if (!pointer || event.pointerId !== undefined && event.pointerId !== pointer.id)
            return;
        crop = pointer.before.crop;
        pointer = null;
        magnifier.hidden = true;
        sync();
    }
    stage.addEventListener('pointercancel', cancelCropPointer);
    stage.addEventListener('lostpointercapture', cancelCropPointer);
    view.addEventListener('blur', cancelCropPointer);
    dialog.addEventListener('keydown', event => {
        if (event.defaultPrevented || isComposing(event)) return;
        if (exportDialog.open || preciseDialog.open) return;
        if (!formatChooser.hidden) {
            if (event.key === 'Escape' && openedEditor) { event.preventDefault(); event.stopPropagation(); formatSelected = true; sync(); changeFormat.focus(); }
            return;
        }
        if (event.key === 'Escape' && framePointer?.active) { event.preventDefault(); event.stopPropagation(); stopFrameDrag(true); return; }
        if (event.key === 'Escape' && !shortcutsPanel.hidden) {
            event.preventDefault(); event.stopPropagation(); showShortcuts(false); return;
        }
        if (matchShortcut(event, 'app')?.id === 'app.help') { event.preventDefault(); showShortcuts(shortcutsPanel.hidden); return; }
        const frameCheckbox = grid.contains(event.target) && event.target.tagName === 'INPUT' && event.target.type === 'checkbox';
        if (currentTab !== 'edit' || tabs.contains(event.target) || shortcutsPanel.contains(event.target) || busy || !session || session.state !== 'ready' || !frameCheckbox && isTextInput(event.target))
            return;
        if (handlePlaybackKey(event)) return;
        const item = matchShortcut(event, 'editor');
        if (!item) return;
        if (timeMode(session) && ['editor.previous', 'editor.next', 'editor.delete'].includes(item.id)) return;
        event.preventDefault(); event.stopPropagation();
        if (item.id === 'editor.previous') previousFrame.click();
        if (item.id === 'editor.next') nextFrame.click();
        if (item.id === 'editor.delete') deleteButton.click();
        if (item.id === 'editor.undo') undoButton.click();
        if (item.id === 'editor.redo') redoButton.click();
        if (item.id === 'editor.export' && !openSave.disabled) openSave.click();
        if (item.id === 'editor.start' || item.id === 'editor.end') {
            const before = snapshot();
            const position = timeMode(session) && source ? Math.round((source.currentTime - session.options.start) * 1000) : current;
            if (item.id === 'editor.start') clipStart = clamp(position, 0, clipEnd - 1);
            else clipEnd = clamp(position + (timeMode(session) ? 0 : 1), clipStart + 1, editableCount(session));
            remember(before); clipControl.update(); sync();
        }
    });
    let historyKey = '';
    function renderHistory() {
        const key = JSON.stringify({ sessions, jobs });
        if (key === historyKey) {
            renderResult();
            return;
        }
        historyKey = key;
        bindText(sessionCount, () => translate("editor.editingDraftsLatestKeptAutomatically", { count: sessions.length, limit: sessionLimit }));
        bindText(jobCount, () => translate("editor.jobHistoryEntriesLatestKeptAutomatically", { count: jobs.length, limit: sessionLimit }));
        sessionList.replaceChildren();
        jobList.replaceChildren();
        for (const item of sessions) {
            const row = node('div', undefined, 'sbe-record');
            row.append(node('span', () => (`${item.title} · ${item.options.kind === 'gif' ? 'GIF' : translate("media.video")} · ${labels[item.state] || item.state} ${item.progress}%${item.cancelling ? translate("editor.cancelling") : ''}`)));
            button(() => (translate("common.open")), () => {
                useSession(item);
                selectTab('edit');
                mainPane.scrollTop = 0;
                const target = !formatChooser.hidden ? gifChoice : item.state === 'ready' && item.options.kind !== 'trim' ? stage : closeEditor;
                target.focus({ preventScroll: true });
            }, row);
            if (active(item.state))
                button(() => (translate("common.cancel")), () => action(async () => { await unwrap(api.cancel({ id: item.id })); await refresh(); }), row);
            else
                button(() => (translate("editor.deleteEditingDraft")), () => action(async () => {
                    if (!confirm(translate("editor.deleteThisEditingDraftAndTemporaryFramesOriginalVideo")))
                        return;
                    await unwrap(api.release({ id: item.id }));
                    try {
                        localStorage.removeItem(`asterodia-edit-v1:${item.id}`);
                    }
                    catch { }
                    if (session?.id === item.id) {
                        stopPlayback();
                        session = null;
                    }
                    await refresh();
                    sync();
                }), row);
            sessionList.append(row);
        }
        for (const job of jobs) {
            const row = node('div', undefined, 'sbe-record');
            row.append(node('span', () => (`${(job.preview ? translate("editor.qualityCheck") : '') + (job.options.kind === 'webp' ? 'WebP' : job.options.kind === 'gif' ? 'GIF' : translate("media.video"))} · ${new Date(job.createdAt).toLocaleString(getLocale())} · ${job.cancelling ? translate("gallery.cancelling") : labels[job.state] || job.state} ${job.progress}%${job.error ? ' · ' + job.error : ''}`)));
            if (job.resources?.known)
                row.append(node('span', () => (translate("editor.encoderRamObservedPeak", { memory: bytes(job.resources.currentBytes), peak: bytes(job.resources.observedPeakBytes) }))));
            if (active(job.state) && job.state !== 'publishing')
                button(() => (translate("common.cancel")), () => action(async () => { await unwrap(api.cancel({ id: job.id })); await refresh(); }), row);
            if (job.state === 'completed' && (job.resultFileId || job.preview))
                button(() => (translate("editor.viewResult")), () => { selectedJob = job.id; renderResult(); }, row);
            if (['failed', 'cancelled', 'interrupted'].includes(job.state)) {
                const retry = button(() => (translate("editor.runAgainWithTheSameSettings")), () => action(async () => {
                    const next = await unwrap(api.create({ ...job.options, requestId: crypto.randomUUID() }));
                    selectedJob = next.id;
                    if (job.preview) { previewError = ''; previewJobs.set(job.sessionId || job.options.sessionId, { ...next, preview: true, state: next.state || 'pending' }); }
                    await refresh();
                }), row);
                if (job.preview && jobs.some(other => other.preview && (other.sessionId || other.options.sessionId) === (job.sessionId || job.options.sessionId) && active(other.state))) retry.disabled = true;
                retry.disabled ||= !sessions.some(item => item.id === (job.sessionId || job.options.sessionId) && item.state === 'ready');
                if (retry.disabled) bindAttribute(retry, 'title', () => translate("editor.prepareTheEditingDraftAgainBeforeSaving"));
            }
            jobList.append(row);
            if (job.outputNotice) row.append(node('p', () => translateMessage(job.outputNotice), 'sbe-hint'));
        }
        if (!sessions.length)
            sessionList.append(node('p', () => translate('editor.tabs.noDrafts'), 'sbe-hint'));
        if (!jobs.length) jobList.append(node('p', () => translate('editor.tabs.noJobs'), 'sbe-hint'));
        renderResult();
    }
    let shownResult = '';
    function renderResult() {
        const job = jobs.find(j => j.id === selectedJob && j.state === 'completed' && (j.resultFileId || j.preview));
        const id = job?.id || '';
        if (shownResult === id)
            return;
        shownResult = id;
        for (const video of resultBox.querySelectorAll('video')) {
            video.pause();
            video.removeAttribute('src');
            video.load();
        }
        resultBox.replaceChildren();
        if (!job)
            return;
        if (job.outputNotice) resultBox.append(node('p', () => translateMessage(job.outputNotice), 'sbe-hint'));
        const media = node(job.options.kind !== 'trim' ? 'img' : 'video');
        if (job.options.kind !== 'trim')
            bindAttribute(media, 'alt', () => job.preview ? translate("editor.actualQualityPreview") : translate("editor.generatedAnimation"));
        else {
            media.controls = true;
            media.playsInline = true;
        }
        media.src = resultURL(job.id);
        resultBox.append(media);
        const format = job.options.kind;
        if (options.onEditResult && job.resultFileId && !job.preview && (format === 'gif' || format === 'webp')) {
            button(() => translate('editor.editResultAgain'), () => {
                const source = sessions.find(item => item.id === (job.sessionId || job.options.sessionId));
                persist();
                return options.onEditResult({ id: job.resultFileId, kind: 'image', detectedFormat: format, title: source?.title || translate('editor.generatedAnimation') });
            }, resultBox);
        }
        const link = node('a', () => (translate("editor.downloadResult")));
        link.href = resultURL(job.id) + '?download=1';
        link.download = '';
        resultBox.append(link);
        if (options.reveal && !job.preview)
            button(() => (translate("editor.pcFileLocation")), () => action(() => options.reveal(job.id)), resultBox);
    }
    async function refresh() {
        if (dead || reading)
            return;
        reading = true;
        const requestedSessionID = session?.id;
        try {
            const value = await unwrap(api.list());
            if (dead)
                return;
            sessions = value.sessions.filter(item => !item.options.batch);
            jobs = value.jobs.filter(item => !item.options.batch);
            for (const [id, previous] of exportJobs) {
                const latest = jobs.find(job => job.id === previous.id);
                if (latest) exportJobs.set(id, latest);
            }
            for (const job of [...jobs].sort((a, b) => b.createdAt - a.createdAt)) {
                const id = job.sessionId || job.options?.sessionId;
                if (!job.preview && id && !exportJobs.has(id)) exportJobs.set(id, job);
            }
            for (const [id, previous] of previewJobs) {
                const latest = jobs.find(job => job.id === previous.id);
                if (latest) previewJobs.set(id, latest);
                else if (!active(previous.state)) previewJobs.delete(id);
            }
            for (const job of [...jobs].sort((a, b) => b.createdAt - a.createdAt)) {
                const id = job.sessionId || job.options?.sessionId;
                if (job.preview && id && !previewJobs.has(id)) previewJobs.set(id, job);
            }
            try {
                const retained = new Set(sessions.map(item => `asterodia-edit-v1:${item.id}`));
                if (session && (session.localQuick || session.id !== requestedSessionID)) retained.add(storageKey());
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const key = localStorage.key(i);
                    if (key?.startsWith('asterodia-edit-v1:') && !retained.has(key)) localStorage.removeItem(key);
                }
            } catch { }
            if (session) {
                const latest = sessions.find(item => item.id === session.id);
                if (latest) {
                    if (session.state !== 'ready' && latest.state === 'ready')
                        useSession(latest);
                    else
                        session = latest;
                } else if (!session.localQuick && session.id === requestedSessionID) {
                    stopPlayback();
                    stopFrameDrag();
                    paintSerial++;
                    session = null;
                    imageCache.clear();
                    lastPreview = null;
                    report(translate("editor.anOldEditingDraftWasCleanedUpReopenThe"));
                }
            }
            renderHistory();
            sync();
            if (session?.state === 'ready')
                void updateResources();
        }
        catch (e) {
            if (!dead)
                report(e.message || translate("editor.couldNotConnectToThePcJobStatusWill"), true);
        }
        finally {
            reading = false;
            if (!dead) {
                clearTimeout(pollTimer);
                pollTimer = setTimeout(refresh, 2000);
            }
        }
    }
    kind.addEventListener('change', () => { loadQuality(); sync(); });
    function selectFormat(value) {
        const returningToFrames = value !== 'trim' && kind.value === 'trim' && session?.options.quickVideo && frameDraftBeforeTrim;
        kind.value = value; formatSelected = true; openedEditor = true;
        if (value === 'trim' && session && !timeMode(session)) {
            const duration = videoDuration();
            const width = source?.videoWidth || session.width, height = source?.videoHeight || session.height;
            persist();
            frameDraftBeforeTrim = session;
            start.value = '0'; end.value = String(duration);
            useQuickVideo(duration, width, height);
        } else if (returningToFrames) {
            useSession(frameDraftBeforeTrim);
            frameDraftBeforeTrim = null;
        }
        selectTab('edit');
        loadQuality(); sync(); startContent();
        const target = session?.state === 'ready' && !timeMode(session) ? stage : source && !source.hidden ? source : closeEditor;
        target.focus({ preventScroll: true });
    }
    function startContent() {
        if (contentStarted) return;
        contentStarted = true;
        if (source && file?.src) source.src = file.src;
        if (!maybePrepareInitialFrames() && !preciseRequest) void loadOverview();
        void refresh();
    }
    dialog.addEventListener('close', event => { if (event.target === dialog) { persist(); destroy(); onClose?.(); } });
    function destroy() {
        if (dead)
            return;
        dead = true;
        outputControls.destroy();
        stopLanguage();
        stopFrameDrag(); clearTimeout(frameClickTimer);
        view.removeEventListener('pointermove', moveFramePointer); view.removeEventListener('pointerup', finishFramePointer);
        view.removeEventListener('pointercancel', cancelFramePointer); view.removeEventListener('blur', cancelFramePointer);
        paintSerial++;
        stopPlayback();
        stopFollowingPlayback();
        clearTimeout(pollTimer);
        clearTimeout(resourceTimer);
        clearTimeout(navTimer);
        view.removeEventListener('resize', scheduleLayout);
        mainPane.removeEventListener('toggle', scheduleLayout, true);
        resizeObserver?.disconnect();
        if (layoutFrame !== null)
            view.cancelAnimationFrame(layoutFrame);
        layoutFrame = null;
        lastPreview = null;
        magnifier.hidden = true;
        magnifierImage = null;
        view.removeEventListener('blur', cancelCropPointer);
        resourceSerial++;
        imageCache.clear();
        overviewGrid.replaceChildren();
        if (source) {
            source.pause();
            source.removeAttribute('src');
            source.load();
        }
        for (const video of resultBox.querySelectorAll('video')) {
            video.pause();
            video.removeAttribute('src');
            video.load();
        }
        dialog.remove();
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    }
    if (typeof dialog.showModal === 'function')
        dialog.showModal();
    else
        dialog.setAttribute('open', '');
    loadQuality();
    sync();
    const stopLanguage = localizeWidget(dialog);
    if (file) selectFormat(file.nativeWebP || file.detectedFormat === 'webp' ? 'webp' : 'gif');
    else startContent();
    return { destroy };
}
