import { useEffect, useRef, type RefObject } from 'react'
import type { MediaSummaryDto } from '@contracts/media-v2'

const batchLimit = 32
const scrollDelay = 160
const pendingDelay = 12_000
interface ReadyCover { mediaId: number; fileId: number }

export function thumbnailPriorityTarget(media: MediaSummaryDto) {
    const fileId = media.galleryFile?.id ?? media.cover?.fileId
    return { 'data-thumbnail-file-id': fileId, 'data-thumbnail-media-id': !fileId && media.fileCount > 0 ? media.id : undefined }
}

export function useThumbnailPriority(
    gridRef: RefObject<HTMLDivElement | null>,
    scrollRef: RefObject<HTMLDivElement | null>,
    items: readonly unknown[],
    renderedSlots: string,
    enabled: boolean,
    onReady?: (fileIds: number[], covers: ReadyCover[]) => void
) {
    const rescan = useRef<() => void>(() => {})
    const notify = useRef(onReady)
    const previousPending = useRef(new Set<number>())
    notify.current = onReady

    useEffect(() => {
        const grid = gridRef.current, scroll = scrollRef.current
        if (!enabled || !grid || !scroll) return
        let timer: ReturnType<typeof setTimeout> | undefined
        let request: AbortController | undefined
        let disposed = false, rescanAfterRequest = false
        let submitted = '', pollAt = 0, pending = previousPending.current

        function schedule(delay = scrollDelay) {
            if (disposed) return
            clearTimeout(timer)
            timer = setTimeout(() => { void scan() }, delay)
        }
        function visibleIDs() {
            const viewport = scroll!.getBoundingClientRect()
            const files = new Set<number>(), albums = new Set<number>()
            for (const slot of grid!.querySelectorAll<HTMLElement>('[data-thumbnail-file-id],[data-thumbnail-media-id]')) {
                const box = slot.getBoundingClientRect()
                if (box.bottom <= viewport.top || box.top >= viewport.bottom || box.right <= viewport.left || box.left >= viewport.right) continue
                if (slot.dataset.thumbnailFileId) files.add(Number(slot.dataset.thumbnailFileId))
                else if (slot.dataset.thumbnailMediaId) albums.add(Number(slot.dataset.thumbnailMediaId))
                if (files.size + albums.size >= batchLimit) break
            }
            return { fileIds: [...files].sort((a, b) => a - b), mediaIds: [...albums].sort((a, b) => a - b) }
        }
        async function scan() {
            if (document.hidden) return
            if (request) { rescanAfterRequest = true; return }
            const ids = visibleIDs()
            if (!ids.fileIds.length && !ids.mediaIds.length) { submitted = ''; pending.clear(); return }
            const body = JSON.stringify(ids)
            if (body === submitted && (!pending.size || Date.now() < pollAt)) {
                if (pending.size) schedule(Math.max(scrollDelay, pollAt - Date.now()))
                return
            }
            const own = request = new AbortController()
            try {
                const response = await fetch('/api/thumbnails/priority', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: own.signal,
                })
                if (!response.ok) return
                const status: { ready?: number[]; pending?: number[]; covers?: ReadyCover[] } = await response.json()
                if (disposed || !Array.isArray(status.ready) || !Array.isArray(status.pending)) return
                const finished = status.ready.filter(id => pending.has(id))
                submitted = body
                pending = new Set(status.pending)
                previousPending.current = pending
                const covers = status.covers ?? []
                if (finished.length || covers.length) notify.current?.(finished, covers)
            } catch { /* Thumbnail generation continues without a priority hint. */ }
            finally {
                request = undefined
                pollAt = Date.now() + pendingDelay
                if (rescanAfterRequest) { rescanAfterRequest = false; schedule() }
                else if (pending.size) schedule(pendingDelay)
            }
        }
        const changed = () => schedule()
        rescan.current = changed
        scroll.addEventListener('scroll', changed, { passive: true })
        window.addEventListener('resize', changed)
        document.addEventListener('visibilitychange', changed)
        schedule()
        return () => {
            disposed = true
            rescan.current = () => {}
            request?.abort()
            clearTimeout(timer)
            scroll.removeEventListener('scroll', changed)
            window.removeEventListener('resize', changed)
            document.removeEventListener('visibilitychange', changed)
        }
    }, [gridRef, scrollRef, enabled])

    useEffect(() => { rescan.current() }, [items, renderedSlots])
}
