import { readPreference } from './preferences.js'
import { translate, bindText, bindAttribute, localizeWidget } from './i18n.js'
import { matchShortcut, isComposing, isTextInput } from './shortcuts.js';
import { observePlayback } from './player-performance.js';
const preferenceKey = 'asterodia:player-seek-seconds:v1';
const audioPreferenceKey = 'asterodia:player-audio:v1';
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const isFrameShortcut = id => id === 'player.previousFrame' || id === 'player.nextFrame';

// undefined requests another window. null means the video has no frame in
// that direction. Seek inside the chosen frame to avoid boundary rounding.
function adjacentFrameTime(window, position, direction, duration) {
    if (!window) return undefined;
    const { start, end, atStart, atEnd, times } = window;
    if (position < start || (position >= end && !atEnd) || (position < times[0] && !atStart)) return undefined;
    const after = times.findIndex(time => time > position + 0.000001);
    const current = after < 0 ? times.length - 1 : Math.max(0, after - 1);
    const target = current + direction;
    if (target < 0) return atStart ? null : undefined;
    if (target >= times.length) return atEnd ? null : undefined;
    const next = times[target + 1] ?? (atEnd ? duration : undefined);
    if (next === undefined) return undefined;
    const frame = times[target];
    return clamp(frame + Math.min(0.02, Math.max(0, next - frame) / 2), 0, duration);
}
export function readSeekSeconds() {
    try { const n = Number(readPreference(preferenceKey)); return Number.isInteger(n) && n >= 1 && n <= 300 ? n : 10; }
    catch { return 10; }
}
function readAudioPreference() {
    try {
        const saved = JSON.parse(readPreference(audioPreferenceKey));
        if (saved && typeof saved.volume === 'number' && Number.isFinite(saved.volume) && saved.volume >= 0 && saved.volume <= 1 && typeof saved.muted === 'boolean') return saved;
    } catch {}
    return { volume: 1, muted: false };
}
export function formatTime(value) {
    if (!Number.isFinite(value) || value < 0) return '0:00';
    const n = Math.floor(value), hours = Math.floor(n / 3600);
    return (hours ? hours + ':' : '') + (hours ? String(Math.floor(n / 60) % 60).padStart(2, '0') : Math.floor(n / 60)) + ':' + String(n % 60).padStart(2, '0');
}

// Shared by the desktop WebView and the browser. Owns all listeners and timers.
import { createFullscreenController } from './fullscreen.js';

export function mountVideoPlayer(host, { src, fileId, kind = 'video', title = translate("media.videoTitle"), poster, onError, keyboardSeek = true, externalScreen = false, fullscreenAction, windowFullscreen, repeatState } = {}) {
    const doc = host.ownerDocument, root = doc.createElement('section');
    root.className = 'sb-player' + (kind === 'audio' ? ' sbp-audio' : ''); bindAttribute(root, 'aria-label', () => title + translate("player.player")); root.tabIndex = 0;
    const node = (tag, className, text) => { const el = doc.createElement(tag); if (className) el.className = className; if (typeof text === 'function') bindText(el, text); else if (text) bindText(el, () => text); return el; };
    if (externalScreen) root.classList.add('sbp-external-screen');
    const listeners = new Set();
    const on = (el, event, fn, options) => { el.addEventListener(event, fn, options); const remove = () => { el.removeEventListener(event, fn, options); listeners.delete(remove); }; listeners.add(remove); return remove; };
    const button = (label, text, action, parent) => { const el = node('button', '', text); el.type = 'button'; const read = typeof label === 'function' ? label : () => label; bindAttribute(el, 'aria-label', read); bindAttribute(el, 'title', read); on(el, 'click', action); parent.append(el); return el; };
    const icons = {
        play: '<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/>',
        pause: '<path d="M7 5h4v14H7zm6 0h4v14h-4z" fill="currentColor" stroke="none"/>',
        volume: '<path d="M3 9h4l5-4v14l-5-4H3z"/><path d="M16 8q5 4 0 8m3-11q8 7 0 14"/>',
        muted: '<path d="M3 9h4l5-4v14l-5-4H3z"/><path d="m16 9 6 6m0-6-6 6"/>',
        settings: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2"/>',
        fullscreen: '<path d="M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6"/>',
    };
    const icon = (el, name) => { el.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + icons[name] + '</svg>'; };
    const screen = node('div', 'sbp-screen'), video = node(kind === 'audio' ? 'audio' : 'video');
    const performanceStats = observePlayback(video);
    const surface = kind === 'audio' ? node('div', 'sbp-artwork', '♫') : video;
    if (kind === 'audio') {
        bindAttribute(surface, 'aria-label', () => title);
        if (poster) {
            const artwork = node('img'); artwork.alt = title; artwork.src = poster;
            on(artwork, 'error', () => artwork.remove(), { once: true }); surface.append(artwork);
        }
    }
    const audioPreference = readAudioPreference();
    video.volume = audioPreference.volume; video.muted = audioPreference.muted;
    video.src = src || ''; video.preload = 'none'; video.playsInline = true; video.setAttribute('aria-label', title);
    if (poster && kind !== 'audio') video.poster = poster;
    const feedback = node('div', 'sbp-feedback'); feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
    const message = node('p', 'sbp-message'); message.hidden = true;
    const overlay = node('div', 'sbp-overlay'), seek = node('input', 'sbp-timeline');
    seek.type = 'range'; seek.min = '0'; seek.max = '0'; seek.step = '0.1'; seek.value = '0'; bindAttribute(seek, 'aria-label', () => translate("player.playbackPosition"));
    const controls = node('div', 'sbp-controls');
    let clickTimer, hideTimer, feedbackTimer, lastTap = null, touchStart = null, lastTouch = -Infinity, seconds = readSeekSeconds(), destroyed = false;
    const canStepFrames = kind === 'video' && Number.isSafeInteger(fileId) && fileId > 0;
    let frameWindow = null, frameRequest = null;
    const frameSteps = [];
    function showFeedback(text) { bindText(feedback, () => text); feedback.classList.add('is-visible'); clearTimeout(feedbackTimer); feedbackTimer = setTimeout(() => feedback.classList.remove('is-visible'), 900); }
    let immersive = false, keyboardFocus = false, pointerHeld = false;
    function hideControls() {
        if (destroyed) return;
        if (immersive && (pointerHeld || !settings.hidden || !repeatPanel.hidden || keyboardFocus && overlay.contains(doc.activeElement))) return;
        // Mouse clicks must not leave focus inside controls that are about to hide.
        if (immersive && overlay.contains(doc.activeElement)) root.focus({ preventScroll: true });
        clearTimeout(hideTimer); root.classList.remove('is-awake');
        if (immersive) { overlay.inert = true; overlay.setAttribute('aria-hidden', 'true'); }
    }
    function wake(fromKeyboard) {
        if (destroyed) return;
        if (typeof fromKeyboard === 'boolean') keyboardFocus = fromKeyboard;
        root.classList.add('is-awake'); overlay.inert = false; overlay.removeAttribute('aria-hidden');
        clearTimeout(hideTimer);
        if (immersive || !video.paused) hideTimer = setTimeout(hideControls, immersive ? 2000 : 2500);
    }
    function setFullscreen(value) {
        if (immersive === value) return;
        immersive = value; root.classList.toggle('is-immersive', value);
        // Fullscreen controls overlay the picture; they never reserve video height.
        (value ? overlay : root).append(jumps);
        bindAttribute(fullscreen, 'aria-label', () => translate(value ? 'player.exitFullscreen' : 'player.fullscreen'));
        bindAttribute(fullscreen, 'title', () => translate(value ? 'player.exitFullscreen' : 'player.fullscreen'));
        wake(false);
    }
    function togglePlay() {
        cancelFrameSteps();
        if (video.paused) { const pending = video.play(); pending?.catch(() => { if (!destroyed) { bindText(message, () => translate("player.couldNotStartPlaybackTryAgain")); message.hidden = false; } }); }
        else video.pause();
        wake();
    }
    function jump(delta) {
        if (!Number.isFinite(video.duration) || video.duration <= 0) { showFeedback(translate("player.startPlaybackBeforeSeeking")); return; }
        cancelFrameSteps();
        video.currentTime = clamp(video.currentTime + delta, 0, video.duration);
        showFeedback((delta < 0 ? '↶ ' : '↷ ') + Math.abs(delta) + translate("editor.s")); sync(); wake();
    }
    function cancelFrameSteps() {
        frameSteps.length = 0;
        frameRequest?.abort();
        frameRequest = null;
    }
    async function stepFrame(direction) {
        if (!hasDuration()) { showFeedback(translate('player.startPlaybackBeforeSeeking')); return; }
        if (!video.paused) video.pause();
        frameSteps.push(direction);
        if (frameRequest) return;
        const request = frameRequest = new AbortController();
        try {
            while (frameSteps.length && !request.signal.aborted) {
                const step = frameSteps.shift(), position = video.currentTime;
                let target = adjacentFrameTime(frameWindow, position, step, video.duration);
                if (target === undefined) {
                    const response = await fetch('/api/files/' + fileId + '/frame-times?time=' + encodeURIComponent(position), { signal: request.signal });
                    if (!response.ok) throw new Error('Frame times unavailable');
                    const window = await response.json();
                    if (request.signal.aborted) return;
                    if (!Array.isArray(window?.times) || !window.times.length) throw new Error('Empty frame times');
                    frameWindow = window;
                    target = adjacentFrameTime(frameWindow, position, step, video.duration);
                    if (target === undefined) throw new Error('Incomplete frame times');
                }
                if (target !== null) {
                    video.currentTime = target;
                    syncTime();
                }
            }
        } catch {
            if (!request.signal.aborted) showFeedback(translate('editor.frameLoadingFailed'));
        } finally {
            if (frameRequest === request) {
                frameRequest = null;
                frameSteps.length = 0;
            }
        }
    }
    const play = button(() => (translate("player.play")), '▶', togglePlay, controls);
    const mute = button(() => (translate("player.mute")), '♪', () => { video.muted = !video.muted; audioChanged(); }, controls);
    const volume = node('input', 'sbp-volume'); volume.type = 'range'; volume.min = '0'; volume.max = '1'; volume.step = '0.05'; volume.value = '1'; bindAttribute(volume, 'aria-label', () => translate("player.volume"));
    on(volume, 'input', () => { video.volume = Number(volume.value); video.muted = video.volume === 0; audioChanged(); }); controls.append(volume);
    const time = node('output', 'sbp-time', '0:00 / 0:00'); controls.append(time);
    const rate = node('select', 'sbp-rate'); bindAttribute(rate, 'aria-label', () => translate("player.playbackSpeed"));
    for (const value of [.25, .5, .75, 1, 1.25, 1.5, 1.75, 2]) { const option = node('option', '', value + '×'); option.value = String(value); option.selected = value === 1; rate.append(option); }
    on(rate, 'change', () => { video.playbackRate = Number(rate.value); }); controls.append(rate);
    const settings = node('div', 'sbp-settings'); settings.hidden = true;
    const repeatPanel = node('div', 'sbp-settings sbp-repeat-panel'); repeatPanel.hidden = true;
    const repeatPopover = typeof repeatPanel.showPopover === 'function';
    if (repeatPopover) repeatPanel.setAttribute('popover', 'manual');
    else repeatPanel.classList.add('sbp-repeat-inline');
    let repeatMode = repeatState?.mode === 'one' ? 'one' : 'off';
    let repeatStart = Number.isFinite(repeatState?.start) && repeatState.start >= 0 ? repeatState.start : null;
    let repeatEnd = Number.isFinite(repeatState?.end) && repeatStart !== null && repeatState.end >= repeatStart + .1 ? repeatState.end : null;
    if (repeatState?.mode === 'range' && repeatEnd !== null) repeatMode = 'range';
    let repeatTimer;
    const hasDuration = () => Number.isFinite(video.duration) && video.duration > 0;
    const isRepeating = () => repeatMode !== 'off';
    function scheduleRepeat() {
        clearTimeout(repeatTimer);
        if (destroyed || repeatMode !== 'range' || video.paused || video.ended || video.seeking || !hasDuration()) return;
        const delay = Math.max(25, (repeatEnd - video.currentTime) / Math.max(.01, video.playbackRate) * 1000 + 10);
        repeatTimer = setTimeout(() => { enforceRepeat(); syncTime(); scheduleRepeat(); }, Math.min(delay, 2147483647));
    }
    function enforceRepeat(ended = false) {
        if (destroyed || !hasDuration()) return;
        const range = repeatMode === 'range' && repeatStart !== null && repeatEnd !== null;
        if ((ended && isRepeating()) || (range && !video.paused && (video.currentTime < repeatStart || video.currentTime >= repeatEnd))) {
            video.currentTime = range ? repeatStart : 0;
            if (ended) video.play()?.catch(() => { if (!destroyed) { bindText(message, () => translate('player.couldNotStartPlaybackTryAgain')); message.hidden = false; } });
        }
    }
    function hideRepeatPanel() {
        if (repeatPopover && !repeatPanel.hidden) repeatPanel.hidePopover();
        repeatPanel.hidden = true; repeatButton.setAttribute('aria-expanded', 'false');
    }
    function positionRepeatPanel() {
        if (!repeatPopover || repeatPanel.hidden) return;
        const anchor = repeatButton.getBoundingClientRect(), win = doc.defaultView;
        repeatPanel.style.inset = 'auto'; repeatPanel.style.margin = '0';
        repeatPanel.style.maxHeight = Math.max(1, win.innerHeight - 24) + 'px';
        const rect = repeatPanel.getBoundingClientRect();
        repeatPanel.style.left = clamp(anchor.right - rect.width, 12, Math.max(12, win.innerWidth - rect.width - 12)) + 'px';
        repeatPanel.style.top = Math.max(12, anchor.top - rect.height - 8) + 'px';
    }
    const repeatButton = button(() => translate('player.repeatPlayback'), '↻', () => {
        settings.hidden = true; settingsButton.setAttribute('aria-expanded', 'false');
        if (!repeatPanel.hidden) hideRepeatPanel();
        else {
            repeatPanel.hidden = false; repeatButton.setAttribute('aria-expanded', 'true');
            if (repeatPopover) repeatPanel.showPopover();
            positionRepeatPanel(); repeatOne.focus();
        }
        wake();
    }, controls);
    repeatButton.className = 'sbp-repeat-toggle'; repeatButton.setAttribute('aria-expanded', 'false');
    const repeatOne = button(() => translate('player.repeatOne'), () => translate('player.repeatOne'), () => {
        repeatMode = repeatMode === 'one' ? 'off' : 'one'; updateRepeat();
    }, repeatPanel);
    const points = node('div', 'sbp-repeat-points'); repeatPanel.append(points);
    const pointA = button(() => translate('player.setRepeatStart'), () => translate('player.repeatStart'), () => {
        if (!hasDuration() || !Number.isFinite(video.currentTime) || video.currentTime >= video.duration) { showFeedback(translate('player.invalidRepeatStart')); return; }
        repeatStart = clamp(video.currentTime, 0, video.duration); repeatEnd = null; repeatMode = 'off'; updateRepeat();
    }, points);
    const pointB = button(() => translate('player.setRepeatEnd'), () => translate('player.repeatEnd'), () => {
        if (!hasDuration() || repeatStart === null || !Number.isFinite(video.currentTime) || clamp(video.currentTime, 0, video.duration) < repeatStart + .1) { showFeedback(translate('player.invalidRepeatEnd')); return; }
        repeatEnd = clamp(video.currentTime, 0, video.duration); repeatMode = 'range'; updateRepeat(); enforceRepeat();
    }, points);
    const clearRepeat = button(() => translate('player.clearRepeat'), () => translate('player.clearRepeat'), () => {
        repeatMode = 'off'; repeatStart = repeatEnd = null; updateRepeat();
    }, repeatPanel);
    const repeatStatus = node('p', 'sbp-repeat-status'); repeatStatus.setAttribute('role', 'status'); repeatPanel.append(repeatStatus);
    function updateRepeat() {
        const available = hasDuration();
        video.loop = repeatMode === 'one';
        root.dataset.repeat = repeatMode;
        repeatOne.disabled = pointA.disabled = !available; pointB.disabled = !available || repeatStart === null;
        clearRepeat.disabled = repeatMode === 'off' && repeatStart === null && repeatEnd === null;
        repeatOne.setAttribute('aria-pressed', String(repeatMode === 'one'));
        repeatButton.classList.toggle('is-active', isRepeating());
        const point = value => value === null ? '—' : formatTime(value) + '.' + Math.floor(value * 10 % 10);
        bindText(repeatStatus, () => translate('player.repeatStatus.' + repeatMode) + (repeatStart === null ? '' : ' · A ' + point(repeatStart) + ' · B ' + point(repeatEnd)));
        scheduleRepeat();
    }
    const settingLabel = node('label', '', () => (translate("player.doubleClickTapSeekSeconds"))); const interval = node('input'); interval.type = 'number'; interval.min = '1'; interval.max = '300'; interval.step = '1'; interval.value = String(seconds);
    on(interval, 'change', () => { const n = Number(interval.value); if (Number.isInteger(n) && n >= 1 && n <= 300) { seconds = n; try { localStorage.setItem(preferenceKey, String(n)); } catch {} } interval.value = String(seconds); });
    settingLabel.append(interval); settings.append(settingLabel, node('small', '', () => (translate("player.leftSeeksBackwardRightSeeksForward"))));
    const settingsButton = button(() => (translate("player.playerSettings")), '⚙', () => { hideRepeatPanel(); settings.hidden = !settings.hidden; settingsButton.setAttribute('aria-expanded', String(!settings.hidden)); wake(); if (!settings.hidden) interval.focus(); }, controls);
    icon(settingsButton, 'settings');
    settingsButton.setAttribute('aria-expanded', 'false');
    let expandedDialog = null;
    let previousOverflow = '';
    function leaveExpanded() {
        if (!expandedDialog) return;
        fullscreenController.exit();
        const dialog = expandedDialog; expandedDialog = null;
        root.classList.remove('is-expanded'); setFullscreen(false); host.append(root); dialog.remove();
        doc.body.style.overflow = previousOverflow;
        bindAttribute(fullscreen, 'aria-label', () => translate("player.fullscreen")); if (!destroyed) fullscreen.focus({ preventScroll: true }); wake();
    }
    function expandInWindow() {
        const dialog = node('dialog', 'sbp-fullscreen-dialog');
        bindAttribute(dialog, 'aria-label', () => title + translate("player.suffix.fullscreen")); dialog.setAttribute('data-detail-trigger', '');
        previousOverflow = doc.body.style.overflow; doc.body.style.overflow = 'hidden';
        expandedDialog = dialog; doc.body.append(dialog); dialog.append(root); root.classList.add('is-expanded');
        on(dialog, 'close', leaveExpanded);
        dialog.showModal(); setFullscreen(true); root.focus(); wake();
    }
    const fullscreenController = createFullscreenController(doc, windowFullscreen, () => { if (expandedDialog) expandedDialog.close(); }, () => { bindText(message, () => translate('player.fullscreenFailed')); message.hidden = false; });
    const fullscreen = button(() => (translate("player.fullscreen")), '⛶', async () => {
        if (fullscreenAction) { fullscreenAction(); return; }
        if (expandedDialog) { fullscreenController.exit(); expandedDialog.close(); return; }
        expandInWindow();
        void fullscreenController.enter();
    }, controls);
    icon(fullscreen, 'fullscreen');
    const jumps = node('div', 'sbp-jumps'); bindAttribute(jumps, 'aria-label', () => translate("player.seek"));
    for (const delta of [-300, -60, -30, -10, 10, 30, 60, 300]) {
        const text = () => (delta < 0 ? '-' : '+') + (Math.abs(delta) >= 60 ? Math.abs(delta) / 60 + translate("player.min") : Math.abs(delta) + translate("editor.s"));
        const b = button(() => text() + translate("player.suffix.seek"), text, () => jump(delta), jumps); b.dataset.seconds = String(delta);
    }
    const error = () => { bindText(message, () => translate("player.cannotPlayInTheCurrentEnvironmentCheckTheFile")); message.hidden = false; message.setAttribute('role', 'alert'); onError?.(); wake(); };
    const timeText = () => formatTime(video.currentTime) + ' / ' + formatTime(video.duration);
    bindText(time, timeText);
    let lastDuration, lastPaused, lastMuted, lastVolume, lastRate;
    function syncTime() {
        const position = String(video.currentTime || 0), label = timeText();
        if (seek.value !== position) seek.value = position;
        if (seek.getAttribute('aria-valuetext') !== label) seek.setAttribute('aria-valuetext', label);
        if (time.firstChild?.data !== label) time.firstChild.data = label;
    }
    function sync() {
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        if (duration !== lastDuration) {
            lastDuration = duration; seek.disabled = !duration; seek.max = String(duration);
            for (const b of jumps.children) b.disabled = !duration;
            if (duration && (repeatStart >= duration || repeatEnd > duration)) {
                repeatMode = 'off'; repeatStart = repeatEnd = null;
            }
            updateRepeat();
        }
        if (video.paused !== lastPaused) {
            lastPaused = video.paused; icon(play, video.paused ? 'play' : 'pause');
            bindAttribute(play, 'aria-label', () => video.paused ? translate("player.play") : translate("player.pause"));
            bindAttribute(play, 'title', () => video.paused ? translate("player.play") : translate("player.pause"));
            root.classList.toggle('is-paused', video.paused);
        }
        if (video.muted !== lastMuted || video.volume !== lastVolume) {
            lastMuted = video.muted; lastVolume = video.volume;
            icon(mute, video.muted || !video.volume ? 'muted' : 'volume');
            bindAttribute(mute, 'aria-label', () => video.muted ? translate("player.unmute") : translate("player.mute"));
            volume.value = String(video.muted ? 0 : video.volume);
        }
        if (video.playbackRate !== lastRate) { lastRate = video.playbackRate; rate.value = String(video.playbackRate); }
        syncTime();
    }
    function audioChanged() {
        try { localStorage.setItem(audioPreferenceKey, JSON.stringify({ volume: video.volume, muted: video.muted })); } catch {}
        sync();
    }
    function attachSurface(target, { focus = () => root.focus({ preventScroll: true }), bounds = () => target.getBoundingClientRect() } = {}) {
        const owned = [];
        const listen = (event, fn) => owned.push(on(target, event, fn));
        listen('pointermove', () => wake(false));
        listen('pointerdown', () => wake(false));
        function sideAt(x) { const r = bounds(); return x < r.left + r.width / 2 ? -1 : 1; }
        listen('click', event => {
            if (performance.now() - lastTouch < 700 || event.detail > 1) return;
            focus();
            clearTimeout(clickTimer); clickTimer = setTimeout(togglePlay, 500);
        });
        listen('dblclick', event => { event.preventDefault(); if (performance.now() - lastTouch < 700) return; focus(); clearTimeout(clickTimer); jump(sideAt(event.clientX) * seconds); });
        // Pointer gestures avoid synthetic click/dblclick duplication on touch screens.
        listen('pointerdown', event => { if (event.pointerType === 'touch' && event.isPrimary !== false) { lastTouch = performance.now(); touchStart = { id: event.pointerId, x: event.clientX, y: event.clientY, at: lastTouch }; } });
        listen('pointerup', event => {
            if (event.pointerType !== 'touch' || !touchStart || touchStart.id !== event.pointerId) return;
            const now = performance.now(), start = touchStart; touchStart = null; lastTouch = now;
            if (now - start.at > 350 || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 20) { lastTap = null; return; }
            const side = sideAt(event.clientX);
            focus();
            if (lastTap && now - lastTap.at <= 300 && lastTap.side === side) { clearTimeout(clickTimer); lastTap = null; jump(side * seconds); }
            else { clearTimeout(clickTimer); lastTap = { at: now, side }; clickTimer = setTimeout(() => { lastTap = null; togglePlay(); }, 300); }
        });
        listen('pointercancel', () => { touchStart = null; lastTap = null; clearTimeout(clickTimer); });
        return () => { owned.forEach(remove => remove()); touchStart = null; lastTap = null; clearTimeout(clickTimer); };
    }
    if (!externalScreen) attachSurface(surface);
    on(seek, 'input', () => { cancelFrameSteps(); if (Number.isFinite(video.duration)) video.currentTime = clamp(Number(seek.value), 0, video.duration); sync(); });
    on(seek, 'pointermove', event => { const r = seek.getBoundingClientRect(); seek.title = formatTime(clamp((event.clientX - r.left) / Math.max(1, r.width), 0, 1) * Number(seek.max)); });
    for (const event of ['loadedmetadata', 'durationchange', 'ratechange', 'ended', 'emptied']) on(video, event, sync);
    on(video, 'timeupdate', () => { enforceRepeat(); syncTime(); scheduleRepeat(); });
    on(video, 'ended', () => { enforceRepeat(true); syncTime(); scheduleRepeat(); });
    on(video, 'seeked', () => { enforceRepeat(); scheduleRepeat(); });
    on(video, 'seeking', () => clearTimeout(repeatTimer));
    on(video, 'ratechange', scheduleRepeat);
    on(video, 'waiting', () => clearTimeout(repeatTimer));
    on(video, 'emptied', () => { cancelFrameSteps(); frameWindow = null; repeatMode = 'off'; repeatStart = repeatEnd = null; updateRepeat(); });
    on(video, 'volumechange', audioChanged);
    on(video, 'play', () => { cancelFrameSteps(); message.hidden = true; enforceRepeat(); sync(); scheduleRepeat(); wake(); }); on(video, 'pause', () => { clearTimeout(repeatTimer); sync(); wake(); });
    on(video, 'waiting', () => { bindText(message, () => translate("gallery.loading")); message.hidden = false; }); on(video, 'playing', () => { message.hidden = true; scheduleRepeat(); });
    on(video, 'error', error); on(root, 'pointermove', () => wake(false)); on(root, 'focusin', () => wake());
    on(root, 'focusout', () => wake());
    on(root, 'pointerdown', () => { pointerHeld = true; wake(false); });
    const releasePointer = () => { if (pointerHeld) { pointerHeld = false; wake(false); } };
    on(doc, 'pointerup', releasePointer); on(doc, 'pointercancel', releasePointer);
    on(doc.defaultView, 'resize', positionRepeatPanel);
    on(doc, 'fullscreenchange', () => { bindAttribute(fullscreen, 'aria-label', () => immersive ? translate("player.exitFullscreen") : translate("player.fullscreen")); });
    on(root, 'keydown', event => {
        if (event.defaultPrevented || isComposing(event)) return;
        wake(true);
        if (event.key === 'Escape' && !repeatPanel.hidden) { event.preventDefault(); event.stopPropagation(); hideRepeatPanel(); repeatButton.focus(); return; }
        if (event.key === 'Escape' && !settings.hidden) { event.preventDefault(); event.stopPropagation(); settings.hidden = true; settingsButton.setAttribute('aria-expanded', 'false'); settingsButton.focus(); return; }
        const item = matchShortcut(event, 'player');
        if (event.target !== root && event.target !== video && (!isFrameShortcut(item?.id) || isTextInput(event.target))) return;
        if (item && keyboardAction(item.id)) { event.preventDefault(); event.stopPropagation(); }
        else if (keyboardSeek && !event.ctrlKey && !event.altKey && !event.metaKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            event.preventDefault(); event.stopPropagation(); jump(event.key === 'ArrowLeft' ? -seconds : seconds);
        }
    });
    function keyboardAction(id) {
        if (isFrameShortcut(id) && !canStepFrames) return false;
        wake(true);
        if (id === 'player.play' || id === 'player.playAlternative') togglePlay();
        if (id === 'player.backward' || id === 'player.forward') jump(id === 'player.backward' ? -5 : 5);
        if (isFrameShortcut(id)) void stepFrame(id === 'player.previousFrame' ? -1 : 1);
        if (id === 'player.mute') { video.muted = !video.muted; audioChanged(); }
        if (id === 'player.fullscreen') fullscreen.click();
        return true;
    }
    overlay.append(seek, controls, repeatPanel); if (surface !== video) screen.append(surface); screen.append(video, feedback, message, overlay, settings); root.append(screen, jumps); host.append(root); sync(); wake();
    const stopLanguage = localizeWidget(root);
    return { video, root, keyboardAction, attachSurface, isRepeating, setFullscreen, wakeControls: wake,
        getRepeatState: () => ({ mode: repeatMode, start: repeatStart, end: repeatEnd }),
        getPerformance: () => performanceStats.sample(),
        cancelGestures() { clearTimeout(clickTimer); lastTap = null; touchStart = null; },
        destroy() { stopLanguage(); performanceStats.destroy(); destroyed = true; cancelFrameSteps(); fullscreenController.destroy(); leaveExpanded(); clearTimeout(repeatTimer); clearTimeout(clickTimer); clearTimeout(hideTimer); clearTimeout(feedbackTimer); listeners.forEach(remove => remove()); if (doc.fullscreenElement === root) doc.exitFullscreen()?.catch(() => {}); video.pause(); video.removeAttribute('src'); video.load(); root.remove(); } };
}
