import { translate, bindText, bindAttribute, localizeWidget } from './i18n.js';
import { mountVideoPlayer } from './player.js';
import { createFullscreenController } from './fullscreen.js';
import { createViewerQueue } from './viewer-queue.js';
import { createViewerImagePreload } from './viewer-image-preload.js';
import { isTextInput, isComposing, matchShortcut, blockingDialog, shortcutAria, shortcutKeys } from './shortcuts.js';
import { mountViewerViewport } from './viewer-viewport.js';
import { mountViewerPicker } from './viewer-picker.js';

// Adapters keep desktop paths and browser endpoints outside the shared viewer.
export function mountMediaViewer({ mediaId, fileId, getSequence, getFile, contentURL, previewURL, thumbnailURL, listMedia, getAlbum, windowFullscreen, setFavorite, onClose = () => {} }) {
    const doc = document, previousFocus = doc.activeElement, oldOverflow = doc.body.style.overflow;
    for (const media of doc.querySelectorAll('audio,video')) media.pause();
    const node = (tag, cls, value) => { const el = doc.createElement(tag); if (cls) el.className = cls; if (value) bindText(el, typeof value === 'function' ? value : () => value); return el; };
    const button = (label, action, parent, cls) => { const el = node('button', cls, label); el.type = 'button'; el.onclick = action; parent.append(el); return el; };
    const dialog = node('dialog', 'sb-viewer'); dialog.dataset.detailTrigger = 'true';
    bindAttribute(dialog, 'aria-label', () => translate('viewer.mediaViewer'));
    const header = node('header', 'sbv-header'), title = node('h2', '', () => translate('viewer.open'));
    header.append(title);
    const layouts = node('div', 'sbv-layouts'); layouts.setAttribute('role', 'group'); bindAttribute(layouts, 'aria-label', () => translate('viewer.layout'));
    const layoutButtons = [1, 2, 4].map(count => button(() => translate('viewer.layout' + count), () => setLayout(count), layouts));
    const modes = node('div', 'sbv-modes'); modes.setAttribute('role', 'group'); bindAttribute(modes, 'aria-label', () => translate('viewer.viewMode'));
    const separate = button(() => translate('viewer.differentMedia'), () => setMode(false), modes);
    const linked = button(() => translate('viewer.sameMedia'), () => setMode(true), modes);
    header.append(layouts, modes);
    const favoriteButton = setFavorite ? button(null, toggleFavorite, header, 'sbv-favorite') : null;
    const close = button(() => translate('viewer.closeEsc'), () => dialog.close(), header);
    const stage = node('div', 'sbv-stage'), sharedHost = node('div', 'sbv-shared-player'); sharedHost.hidden = true;
    const exitExpanded = button(() => translate('player.exitFullscreen'), toggleExpanded, dialog, 'sbv-exit-expanded');
    exitExpanded.hidden = true;
    const expandedFavoriteButton = setFavorite ? button(null, toggleFavorite, dialog, 'sbv-favorite sbv-favorite-expanded') : null;
    const favoriteError = setFavorite ? node('p', 'sbv-favorite-error') : null;
    if (favoriteError) { favoriteError.setAttribute('role', 'alert'); favoriteError.hidden = true; dialog.append(favoriteError); }
    const status = node('p', 'sbv-status'); status.setAttribute('role', 'status');
    const footer = node('footer', 'sbv-footer'), count = node('span', 'sbv-count');
    const previous = button(() => translate('viewer.previous'), () => navigate(-1), footer);
    footer.append(count); const next = button(() => translate('viewer.next'), () => navigate(1), footer);
    const jumpForm = node('form', 'sbv-jump'), jumpInput = node('input'), jumpError = node('span', 'sbv-jump-error');
    jumpForm.noValidate = true; jumpInput.type = 'number'; jumpInput.min = '1'; jumpInput.step = '1'; jumpInput.inputMode = 'numeric';
    bindAttribute(jumpInput, 'aria-label', () => translate('viewer.fileNumber'));
    bindAttribute(jumpInput, 'placeholder', () => translate('viewer.fileNumber'));
    jumpError.setAttribute('role', 'status');
    jumpForm.append(jumpInput); const jumpButton = button(() => translate('viewer.goToFile'), jumpToFile, jumpForm);
    jumpButton.type = 'submit'; jumpButton.onclick = null;
    jumpForm.onsubmit = event => { event.preventDefault(); jumpToFile(); };
    jumpInput.oninput = () => { bindText(jumpError, () => ''); jumpInput.removeAttribute('aria-invalid'); };
    jumpForm.append(jumpError); footer.append(jumpForm);
    let jumpResource = null, jumpCurrent = null, jumpIndex = null;
    const options = node('div', 'sbv-options'); footer.append(options);
    function option(label, key) {
        const wrap = node('label'), input = node('input'), text = node('span', '', label); input.type = 'checkbox';
        input.onchange = () => {
            const r = resource();
            if (!r) return;
            r[key] = input.checked;
            if (key === 'shuffle') r.queue?.setShuffle(input.checked);
            if (key === 'repeat') r.queue?.setRepeat(input.checked);
            if (key !== 'auto') updateImagePreload();
            controls();
        };
        wrap.append(input, text); options.append(wrap); return input;
    }
    const auto = option(() => translate('viewer.autoNext'), 'auto'), shuffle = option(() => translate('viewer.shuffle'), 'shuffle'), repeat = option(() => translate('viewer.repeatAlbum'), 'repeat');
    dialog.append(header, stage, sharedHost, status, footer); doc.body.append(dialog); doc.body.style.overflow = 'hidden';
    let destroyed = false, panes = [], active, group = null, savedSeparate = null, picker = null, expanded = false;
    const favoriteOverrides = new Map();
    let favoritePending = false, favoriteFailure = null;
    const imagePreload = createViewerImagePreload({ getFile, contentURL, previewURL, thumbnailURL });
    const freshState = () => ({ zoom: 1, x: .5, y: .5 });
    const resource = () => group || active;
    const views = r => r === group ? panes : [r];
    const valid = (r, serial) => !destroyed && !r.dead && r.serial === serial;
    const favoritePhoto = () => setFavorite && resource()?.file?.kind === 'image' ? resource().file : null;
    const isFavorite = file => favoriteOverrides.get(file.id) ?? Boolean(file.isFavorite);
    function renderFavorite() {
        if (!favoriteButton) return;
        const file = favoritePhoto();
        const starred = Boolean(file && isFavorite(file));
        const label = () => translate(starred ? 'gallery.favorite.remove' : 'gallery.favorite.add');
        for (const control of [favoriteButton, expandedFavoriteButton]) {
            control.hidden = !file || expanded !== (control === expandedFavoriteButton);
            control.textContent = starred ? '★' : '☆';
            control.setAttribute('aria-pressed', String(starred));
            control.setAttribute('aria-disabled', String(favoritePending));
            control.setAttribute('aria-keyshortcuts', shortcutAria(shortcutKeys('gallery.favorite')));
            bindAttribute(control, 'aria-label', label);
            bindAttribute(control, 'title', label);
        }
        favoriteError.hidden = !file || favoriteFailure?.fileId !== file.id;
        favoriteError.textContent = favoriteError.hidden ? '' : favoriteFailure.message;
    }
    async function toggleFavorite() {
        const file = favoritePhoto();
        if (!file || favoritePending || destroyed) return;
        const nextFavorite = !isFavorite(file);
        favoritePending = true; favoriteFailure = null; renderFavorite();
        try {
            await setFavorite(file, nextFavorite);
            favoriteOverrides.set(file.id, nextFavorite);
        } catch (error) {
            favoriteFailure = { fileId: file.id, message: error?.message || translate('common.couldNotConfirmTheServerResponse') };
        } finally {
            favoritePending = false;
            if (!destroyed) renderFavorite();
        }
    }
    function updateImagePreload() {
        const r = resource();
        const queue = r?.pendingSequence ? undefined : r?.queue;
        imagePreload.setWindow(queue?.current, queue?.neighbors(5), !r?.loading && Boolean(r?.imageReady));
    }
    function message(r, text) {
        r.message = typeof text === 'function' ? text : () => text;
        for (const pane of views(r)) bindText(pane.status, r.message);
        if (r === resource()) bindText(status, r.message);
    }
    function focusPane(pane = active) { if (!destroyed && pane?.body.isConnected) pane.body.focus({ preventScroll: true }); }
    function select(pane) {
        if (destroyed || !panes.includes(pane) || active === pane && pane.root.classList.contains('is-selected')) return;
        active = pane;
        for (const item of panes) {
            item.root.classList.toggle('is-selected', item === pane);
            item.root.setAttribute('aria-current', item === pane ? 'true' : 'false');
            item.viewport?.select(item === pane);
        }
        updateImagePreload();
        controls();
    }
    function controls() {
        const r = resource(), queue = r?.queue;
        header.hidden = status.hidden = footer.hidden = expanded;
        exitExpanded.hidden = !expanded || Boolean(r?.player);
        renderFavorite();
        previous.disabled = !queue?.hasPrevious || r?.loading; next.disabled = !(queue?.count > 1) || r?.loading;
        auto.disabled = shuffle.disabled = repeat.disabled = !queue?.count || r?.loading;
        auto.checked = Boolean(r?.auto); shuffle.checked = Boolean(r?.shuffle); repeat.checked = Boolean(r?.repeat);
        bindText(count, () => queue?.count ? (queue.index + 1) + ' / ' + queue.count : '0 / 0');
        jumpInput.disabled = jumpButton.disabled = !queue?.count || Boolean(r?.loading);
        jumpInput.max = String(queue?.count || 1);
        if (jumpResource !== r || jumpCurrent !== queue?.current || jumpIndex !== queue?.index) {
            jumpResource = r; jumpCurrent = queue?.current; jumpIndex = queue?.index;
            jumpInput.value = queue?.count ? String(queue.index + 1) : '';
            bindText(jumpError, () => ''); jumpInput.removeAttribute('aria-invalid');
        }
        bindText(title, () => r?.sequence?.title || translate('viewer.open'));
        bindText(status, r?.message || (() => translate('gallery.loading')));
        layoutButtons.forEach((el, i) => { el.setAttribute('aria-pressed', String(panes.length === [1, 2, 4][i])); el.disabled = expanded; });
        separate.setAttribute('aria-pressed', String(!group)); linked.setAttribute('aria-pressed', String(Boolean(group)));
        separate.disabled = linked.disabled = expanded || Boolean(r?.loading) || !r?.queue;
        linked.disabled ||= r?.file?.kind === 'audio';
        sharedHost.hidden = !group?.player;
        group?.player?.setFullscreen(expanded);
        panes.forEach((pane, index) => {
            pane.toolbar.hidden = pane.status.hidden = expanded;
            pane.player?.setFullscreen(expanded && pane === active && !group);
            const current = group || pane;
            pane.expand.hidden = current.file?.kind !== 'image';
            bindText(pane.title, () => (index + 1) + '. ' + (current.file?.title || (current.loading ? translate('gallery.loading') : translate('viewer.emptyPane'))));
            bindAttribute(pane.body, 'aria-label', () => translate('viewer.pane', { number: index + 1 }));
            pane.root.setAttribute('aria-busy', String(current.loading));
            pane.root.classList.toggle('has-audio', current.file?.kind === 'audio' && Boolean(current.player));
            pane.zoomOut.disabled = !pane.viewport || pane.state.zoom <= 1;
            pane.zoomIn.disabled = !pane.viewport || pane.state.zoom >= 8;
            pane.reset.disabled = !pane.viewport;
            bindText(pane.scale, () => Math.round(pane.state.zoom * 100) + '%');
        });
    }
    function zoom(pane, direction) { select(pane); pane.viewport?.zoom(direction); focusPane(pane); }
    function magnifier(el, plus, label) {
        el.innerHTML = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6M6.5 10h7' + (plus ? 'M10 6.5v7' : '') + '"/></svg>';
        bindAttribute(el, 'aria-label', label); bindAttribute(el, 'title', label);
    }
    function newPane(snapshot) {
        const pane = { serial: 0, dead: false, loading: false, mediaId, auto: false, shuffle: false, repeat: false, ...snapshot,
            state: { ...(snapshot?.state || freshState()) }, viewport: null, player: null, detachSurface: null };
        pane.root = node('section', 'sbv-pane');
        const toolbar = pane.toolbar = node('div', 'sbv-pane-toolbar'); pane.title = node('h3'); toolbar.append(pane.title);
        pane.choose = button(() => translate('viewer.chooseMedia'), () => openPicker(pane), toolbar, 'sbv-choose');
        pane.zoomOut = button(null, () => zoom(pane, -1), toolbar, 'sbv-zoom'); magnifier(pane.zoomOut, false, () => translate('viewer.zoomOut'));
        pane.scale = node('output', 'sbv-scale'); toolbar.append(pane.scale);
        pane.zoomIn = button(null, () => zoom(pane, 1), toolbar, 'sbv-zoom'); magnifier(pane.zoomIn, true, () => translate('viewer.zoomIn'));
        pane.reset = button(() => translate('viewer.fit'), () => zoom(pane, 0), toolbar, 'sbv-fit');
        pane.expand = button(() => translate('player.fullscreen'), () => { select(pane); toggleExpanded(); }, toolbar);
        pane.body = node('div', 'sbv-viewport'); pane.body.tabIndex = 0;
        pane.playback = node('div', 'sbv-video'); pane.status = node('p', 'sbv-pane-status');
        pane.root.append(toolbar, pane.body, pane.playback, pane.status);
        pane.root.addEventListener('pointerdown', event => { select(pane); if (!event.target.closest('button,input,select,textarea')) focusPane(pane); }, true);
        pane.root.addEventListener('focusin', () => { if (active !== pane) select(pane); });
        pane.choose.disabled = !listMedia || !getAlbum;
        stage.append(pane.root); return pane;
    }
    function clearViewport(pane) {
        pane.detachSurface?.(); pane.detachSurface = null; pane.viewport?.destroy(); pane.viewport = null; pane.body.replaceChildren();
    }
    function stop(r) {
        // Auto-next and retries can remove the focused player control or map.
        if (r.player?.root.contains(doc.activeElement) || views(r).some(pane => pane.body !== doc.activeElement && pane.body.contains(doc.activeElement))) focusPane();
        for (const pane of views(r)) clearViewport(pane);
        r.player?.destroy(); r.player = null; r.nativeMedia = null;
    }
    function disposePane(pane) { pane.serial++; pane.dead = true; clearViewport(pane); pane.player?.destroy(); pane.player = null; pane.root.remove(); }
    function capture(pane) {
        return { mediaId: pane.mediaId, sequence: pane.sequence, queue: pane.queue, file: pane.file,
            auto: pane.auto, shuffle: pane.shuffle, repeat: pane.repeat, state: { ...pane.state }, pendingSequence: pane.pendingSequence,
            playbackState: pane.nativeMedia ? { time: pane.nativeMedia.currentTime, rate: pane.nativeMedia.playbackRate, volume: pane.nativeMedia.volume, muted: pane.nativeMedia.muted, repeat: pane.player?.getRepeatState() } : pane.playbackState };
    }
    function createViewport(pane, r, own) {
        clearViewport(pane);
        const file = r.file;
        if (!file || file.kind !== 'image' && file.kind !== 'video') return;
        let source = r.nativeMedia;
        if (file.kind === 'image') {
            source = node('img'); source.alt = file.title || ''; source.draggable = false;
        }
        let fallback = false;
        pane.viewport = mountViewerViewport(pane.body, { source, state: pane.state, sharedVideo: r === group, selected: pane === active,
            width: file.width, height: file.height, poster: thumbnailURL(file) || previewURL(file), onChange: controls,
            preview: imagePreload.get(file.id)?.preview,
            onLoad: () => {
                if (!valid(r, own) || r.imageReady) return;
                r.imageReady = true;
                if (r === resource()) updateImagePreload();
            },
            onError: () => {
                if (!valid(r, own)) return;
                if (file.kind === 'image') {
                    const url = previewURL(file);
                    if (!fallback && url && url !== source.getAttribute('src')) { fallback = true; source.src = url; }
                    else message(r, () => translate('viewer.cannotDisplayThisImageYouCanMoveToThe'));
                }
            } });
        if (file.kind === 'image') source.src = contentURL(file);
        if (file.kind === 'image' && !windowFullscreen && r.queue?.count > 1) {
            for (const [side, direction, label] of [['left', -1, 'viewer.previous'], ['right', 1, 'viewer.next']]) {
                const edge = button(null, () => { if (expanded) navigate(direction); }, pane.body, 'sbv-image-edge sbv-image-edge-' + side);
                bindAttribute(edge, 'aria-label', () => translate(label));
            }
        }
        if (r.player) pane.detachSurface = r.player.attachSurface(pane.viewport.surface, {
            focus: () => { select(pane); focusPane(pane); }, bounds: () => pane.body.getBoundingClientRect() });
    }
    async function show(r, autoplay = false, reset = true) {
        const own = ++r.serial; r.loading = true; r.autoplayRequested = autoplay; stop(r);
        if (reset) { r.playbackState = null; for (const pane of views(r)) Object.assign(pane.state, freshState()); }
        r.file = null; r.imageReady = false;
        updateImagePreload();
        message(r, () => translate('gallery.loading')); controls();
        if (!r.queue?.current) { r.loading = false; message(r, () => translate('viewer.noFilesInTheAlbum')); controls(); return; }
        try {
            const id = r.queue.current;
            const file = imagePreload.get(id)?.file ?? await getFile(id);
            if (!valid(r, own)) return;
            r.file = file; message(r, () => file.title || translate('gallery.file', { fileId: file.id }));
            if (file.kind === 'video' || file.kind === 'audio' && panes.length === 1 && !group) {
                r.player = mountVideoPlayer(r === group ? sharedHost : r.playback, { src: contentURL(file), fileId: file.id, kind: file.kind,
                    title: file.title || r.sequence?.title || translate('viewer.open'), poster: thumbnailURL(file) || previewURL(file),
                    keyboardSeek: false, externalScreen: file.kind === 'video', fullscreenAction: toggleExpanded,
                    repeatState: !reset ? r.playbackState?.repeat : undefined });
                r.nativeMedia = r.player.video;
                if (file.kind === 'video') r.nativeMedia.preload = 'auto';
                if (!reset && r.playbackState) {
                    const media = r.nativeMedia, saved = r.playbackState;
                    media.playbackRate = saved.rate; media.volume = saved.volume; media.muted = saved.muted;
                    const restoreTime = () => { if (valid(r, own) && saved.time > 0) media.currentTime = Math.min(saved.time, Number.isFinite(media.duration) ? media.duration : saved.time); };
                    if (media.readyState >= 1) restoreTime(); else media.addEventListener('loadedmetadata', restoreTime, { once: true });
                }
                r.nativeMedia.addEventListener('ended', () => { if (valid(r, own) && !r.player?.isRepeating() && r.auto && r.queue.hasNext) { r.queue.next(); void show(r, true); } });
                r.nativeMedia.addEventListener('error', () => { if (valid(r, own)) message(r, () => translate('viewer.cannotPlayThisFileYouCanMoveToThe')); });
            }
            for (const pane of views(r)) createViewport(pane, r, own);
            if (file.kind === 'audio' && (panes.length > 1 || group)) message(r, () => translate('viewer.audioSingleOnly'));
            else if (!['image', 'video', 'audio'].includes(file.kind)) message(r, () => translate('viewer.thisFileTypeCannotBeDisplayed'));
            if (r.nativeMedia && autoplay) r.nativeMedia.play()?.catch(() => { if (valid(r, own)) message(r, () => translate('viewer.pressPlayToStart')); });
        } catch (error) {
            if (!valid(r, own)) return;
            message(r, () => error.message || translate('viewer.couldNotLoadTheFile'));
            for (const pane of views(r)) button(() => translate('common.retry'), () => { focusPane(pane); void show(r, autoplay, reset); }, pane.body);
        } finally { if (valid(r, own)) { r.loading = false; if (r.imageReady) updateImagePreload(); controls(); } }
    }
    async function loadSequence(r, albumId, startId, autoplay = false) {
        const own = ++r.serial; r.loading = true; stop(r); r.file = null;
        r.pendingSequence = { albumId, startId, autoplay };
        updateImagePreload();
        message(r, () => translate('gallery.loading')); controls();
        try {
            const sequence = await getSequence(albumId);
            if (!valid(r, own)) return;
            r.mediaId = albumId; r.sequence = sequence; r.queue = createViewerQueue(sequence.ids, startId);
            r.pendingSequence = null;
            r.queue.setShuffle(Boolean(r.shuffle)); r.queue.setRepeat(Boolean(r.repeat));
            await show(r, autoplay);
        } catch (error) {
            if (!valid(r, own)) return;
            r.loading = false; message(r, () => error.message || translate('gallery.couldNotLoadTheAlbum'));
            for (const pane of views(r)) button(() => translate('common.retry'), () => { focusPane(pane); void loadSequence(r, albumId, startId, autoplay); }, pane.body);
            controls();
        }
    }
    function navigate(direction) {
        const r = resource();
        if (!r?.queue || r.loading || (direction < 0 ? !r.queue.hasPrevious : r.queue.count < 2)) return;
        const playing = Boolean(r.nativeMedia && !r.nativeMedia.paused);
        focusPane(); if (direction < 0) r.queue.previous(); else { if (r.queue.hasNext) r.queue.next(); else r.queue.jump(0); }
        void show(r, playing);
    }
    function jumpToFile() {
        const r = resource();
        if (destroyed || picker || !r?.queue?.count || r.loading) return;
        const number = Number(jumpInput.value);
        if (!jumpInput.value.trim() || !Number.isInteger(number) || number < 1 || number > r.queue.count) {
            bindText(jumpError, () => translate('viewer.fileNumberRange', { count: r.queue.count }));
            jumpInput.setAttribute('aria-invalid', 'true'); jumpInput.focus(); return;
        }
        bindText(jumpError, () => ''); jumpInput.removeAttribute('aria-invalid');
        const current = r.queue.current, playing = Boolean(r.nativeMedia && !r.nativeMedia.paused);
        r.queue.jump(number - 1); focusPane();
        if (r.queue.current !== current) void show(r, playing); else controls();
    }
    function openPicker(pane) {
        if (!listMedia || !getAlbum) return;
        select(pane); picker?.destroy(); const target = group || pane;
        picker = mountViewerPicker(dialog, { listMedia, getAlbum, mediaId: target.mediaId,
            onClose: () => { picker = null; }, onSelect: selection => {
                if (destroyed || target.dead) return;
                for (const view of views(target)) Object.assign(view.state, freshState());
                focusPane(); void loadSequence(target, selection.mediaId, selection.fileId);
            } });
    }
    function rebuild(snapshots, chosen = 0) {
        for (const pane of panes) disposePane(pane);
        panes = snapshots.map(snapshot => newPane(snapshot)); stage.dataset.layout = String(panes.length);
        active = panes[Math.min(chosen, panes.length - 1)]; select(active); focusPane();
    }
    function setLayout(size) {
        if (destroyed || expanded || panes.length === size) return;
        picker?.destroy();
        const ordered = size < panes.length ? [active, ...panes.filter(pane => pane !== active)] : panes;
        const kept = new Set(ordered.slice(0, size));
        group?.player?.cancelGestures();
        for (const pane of panes) {
            pane.player?.cancelGestures();
            if (!kept.has(pane)) disposePane(pane);
        }
        // Keep surviving DOM nodes in place: moving a playing <video> may reload it.
        panes = panes.filter(pane => kept.has(pane));
        while (panes.length < size) {
            const pane = newPane(); panes.push(pane);
            if (group) { bindText(pane.status, group.message || (() => '')); if (group.file) createViewport(pane, group, group.serial); }
            else message(pane, () => translate('viewer.emptyPane'));
        }
        stage.dataset.layout = String(size);
        for (const pane of panes) {
            if (!group && pane.file?.kind === 'audio' && size > 1 && pane.player) {
                pane.playbackState = capture(pane).playbackState; stop(pane);
                message(pane, () => translate('viewer.audioSingleOnly'));
            } else if (!group && pane.file?.kind === 'audio' && size === 1 && !pane.player && !pane.loading) void show(pane, false, false);
            pane.viewport?.render();
        }
        focusPane();
        controls();
    }
    function setMode(same) {
        if (destroyed || expanded || same === Boolean(group) || resource()?.loading || !resource()?.queue) return;
        picker?.destroy();
        const size = panes.length;
        if (same) {
            if (active.file?.kind === 'audio') return;
            savedSeparate = { panes: panes.map(capture), chosen: panes.indexOf(active) };
            const snapshot = capture(active), wasPlaying = Boolean(active.nativeMedia && !active.nativeMedia.paused);
            const queue = createViewerQueue(snapshot.sequence.ids, snapshot.queue.current);
            queue.setShuffle(snapshot.shuffle); queue.setRepeat(snapshot.repeat);
            group = { ...snapshot, queue, serial: 0, dead: false, loading: false, file: null, player: null };
            rebuild(Array.from({ length: size }, () => ({ state: { ...snapshot.state } })), savedSeparate.chosen);
            void show(group, wasPlaying, false);
        } else {
            const oldGroup = group; oldGroup.dead = true; oldGroup.serial++; stop(oldGroup); group = null;
            const snapshots = savedSeparate?.panes.slice(0, size) || [];
            while (snapshots.length < size) snapshots.push(undefined);
            rebuild(snapshots, Math.min(savedSeparate?.chosen || 0, size - 1)); savedSeparate = null;
            panes.forEach(pane => {
                if (pane.pendingSequence) { const pending = pane.pendingSequence; void loadSequence(pane, pending.albumId, pending.startId, false); }
                else if (pane.queue) void show(pane, false, false);
                else message(pane, () => translate('viewer.emptyPane'));
            });
        }
        controls();
    }
    function leaveExpanded() {
        expanded = false; dialog.classList.remove('sbv-expanded'); controls(); focusPane();
        for (const pane of panes) pane.viewport?.render();
    }
    const fullscreenController = createFullscreenController(doc, windowFullscreen, leaveExpanded, () => { const r = resource(); if (r) message(r, () => translate('player.fullscreenFailed')); });
    function toggleExpanded() {
        if (expanded) { fullscreenController.exit(); leaveExpanded(); return; }
        expanded = true; dialog.classList.add('sbv-expanded'); controls(); focusPane();
        void fullscreenController.enter();
        for (const pane of panes) pane.viewport?.render();
    }
    const cancel = event => { if (picker) return; if (expanded) { event.preventDefault(); toggleExpanded(); } };
    const pointermove = () => { if (expanded) resource()?.player?.wakeControls(false); };
    const wheel = event => {
        if (event.defaultPrevented || !event.ctrlKey || event.altKey || !event.deltaY || blockingDialog(doc) !== dialog || isTextInput(event.target)) return;
        const pane = panes.find(pane => pane.body.contains(event.target));
        if (!pane?.viewport) return;
        event.preventDefault(); event.stopPropagation();
        zoom(pane, event.deltaY < 0 ? 1 : -1);
    };
    const keydown = event => {
        if (event.defaultPrevented || isComposing(event) || !dialog.contains(event.target) || blockingDialog(doc) !== dialog || isTextInput(event.target)) return;
        if (expanded && event.key === 'Tab') resource()?.player?.wakeControls(true);
        // The minimap rectangle owns arrows while it has keyboard focus.
        if (event.target.closest?.('[data-minimap-control]') && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.startsWith('Arrow')) return;
        const item = matchShortcut(event, 'viewer');
        if (item) {
            event.preventDefault(); event.stopImmediatePropagation();
            if (item.id === 'viewer.previous' || item.id === 'viewer.next') navigate(item.id === 'viewer.previous' ? -1 : 1);
            else zoom(active, item.id === 'viewer.zoomIn' ? 1 : item.id === 'viewer.zoomOut' ? -1 : 0);
            return;
        }
        if (favoritePhoto() && matchShortcut(event, 'gallery')?.id === 'gallery.favorite') {
            event.preventDefault(); event.stopImmediatePropagation();
            void toggleFavorite(); return;
        }
        const mediaKey = matchShortcut(event, 'player');
        if (!mediaKey || mediaKey.id === 'player.play' && event.target.closest?.('button')) return;
        if (mediaKey.id === 'player.fullscreen') toggleExpanded();
        else if (!resource()?.player?.keyboardAction(mediaKey.id)) return;
        event.preventDefault(); event.stopImmediatePropagation();
    };
    doc.addEventListener('keydown', keydown, true); dialog.addEventListener('cancel', cancel); dialog.addEventListener('pointermove', pointermove);
    dialog.addEventListener('wheel', wheel, { passive: false });
    const stopLanguage = localizeWidget(dialog);
    function destroy() {
        if (destroyed) return; destroyed = true; picker?.destroy(); stopLanguage();
        imagePreload.destroy();
        if (group) { group.dead = true; group.serial++; stop(group); }
        for (const pane of panes) disposePane(pane);
        doc.removeEventListener('keydown', keydown, true); dialog.removeEventListener('cancel', cancel); dialog.removeEventListener('pointermove', pointermove); dialog.removeEventListener('close', closed);
        dialog.removeEventListener('wheel', wheel);
        fullscreenController.destroy();
        dialog.remove(); doc.body.style.overflow = oldOverflow;
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    }
    function closed() { if (destroyed) return; destroy(); onClose(); }
    dialog.addEventListener('close', closed); dialog.showModal();
    panes = [newPane()]; stage.dataset.layout = '1'; active = panes[0]; select(active); close.focus();
    void loadSequence(active, mediaId, fileId, true);
    function getPerformance() {
        return { linked: Boolean(group), layout: panes.length,
            players: (group ? [group] : panes).filter(r => r.player).map(r => ({ fileId: r.file?.id, ...r.player.getPerformance() })),
            views: panes.map(pane => pane.viewport?.getPerformance() || null) };
    }
    // Available in desktop DevTools without a global variable or background sampler.
    Object.defineProperty(dialog, 'getPlaybackPerformance', { value: getPerformance });
    return { destroy, dialog, getPerformance, get currentFile() { return resource()?.file; } };
}
