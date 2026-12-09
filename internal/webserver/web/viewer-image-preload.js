const maxConcurrent = 2;
const maxPreviewBytes = 1024 * 1024;

async function readPreview(url, signal) {
    const response = await fetch(url, { signal, priority: 'low' });
    const type = response.headers.get('content-type')?.split(';')[0];
    if (!response.ok || !type?.startsWith('image/') || Number(response.headers.get('content-length')) > maxPreviewBytes) {
        await response.body?.cancel();
        return null;
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxPreviewBytes) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    if (signal.aborted || !size) return null;
    // Keep a small, self-contained image that can be reused even with HTTP no-store.
    return new Promise(resolve => {
        const file = new window.FileReader();
        file.onload = () => resolve(file.result);
        file.onerror = () => resolve(null);
        file.readAsDataURL(new window.Blob(chunks, { type }));
    });
}

export function createViewerImagePreload({ getFile, contentURL, previewURL, thumbnailURL }) {
    const entries = new Map();
    let neighbors = [], enabled = false, pending = 0;

    async function load(id, entry) {
        const { signal } = entry.controller;
        pending++;
        try {
            const file = await getFile(id);
            if (signal.aborted || file?.kind !== 'image') return;
            entry.file = file;
            const original = contentURL(file);
            const candidates = new Set([
                file.hasPreview === false ? null : previewURL(file),
                file.hasThumbnail === false ? null : thumbnailURL(file),
            ]);
            for (const url of candidates) {
                if (signal.aborted) return;
                if (!url || url === original) continue;
                try {
                    const preview = await readPreview(url, signal);
                    if (preview) {
                        if (!signal.aborted) entry.preview = preview;
                        return;
                    }
                } catch { /* The next candidate or the original can still be displayed. */ }
            }
        } catch { /* A failed background read is retried through normal navigation. */ }
        finally { pending--; schedule(); }
    }

    function schedule() {
        if (!enabled) return;
        for (const id of neighbors) {
            if (pending >= maxConcurrent) return;
            if (entries.has(id)) continue;
            const entry = { controller: new AbortController(), file: null, preview: null };
            entries.set(id, entry);
            void load(id, entry);
        }
    }

    function setWindow(current, nearby = [], ready = false) {
        neighbors = nearby;
        enabled = ready;
        const keep = new Set([current, ...nearby]);
        for (const [id, entry] of entries) {
            if (keep.has(id)) continue;
            entry.controller.abort();
            entries.delete(id);
        }
        schedule();
    }

    return { get: id => entries.get(id), setWindow, destroy: () => setWindow(undefined) };
}
