import { useLayoutEffect, useRef, useState } from 'react'
import type { MediaSummaryDto } from '@contracts/media-v2'
import type { createGalleryStore, GallerySnapshot } from '../gallery/galleryStore'
import { galleryDisplayKey } from '../gallery/useGallerySelection'

type GalleryStore = Pick<ReturnType<typeof createGalleryStore>, 'getSnapshot' | 'loadMore'>
type Entry = { key: string; mediaId: number; fileOffset?: number }
type Results = { entries: Entry[]; index: number; offset: number; total: number }

const entryOf = (row: MediaSummaryDto): Entry => ({
    key: galleryDisplayKey(row), mediaId: row.id, fileOffset: row.galleryFileOffset,
})

function reconcileTotal(results: Results, list: GallerySnapshot['list']): Results | null {
    if (list.status !== 'ready' || list.page.total === results.total) return results
    const key = results.entries[results.index].key
    const entries = list.page.data.map(entryOf)
    const index = entries.findIndex(entry => entry.key === key)
    return index < 0 ? null : { entries, index, offset: list.nextOffset, total: list.page.total }
}

export function useSearchResultNavigation({ enabled, store, filterKey, detailMediaId, blocked, select }: {
    enabled: boolean
    store: GalleryStore
    filterKey: string
    detailMediaId: number | null
    blocked: boolean
    select(mediaId: number, fileOffset?: number): boolean | Promise<boolean>
}) {
    const [results, setResults] = useState<Results | null>(null)
    const [moving, setMoving] = useState(false)
    const [failed, setFailed] = useState(false)
    const pending = useRef<object | null>(null)

    useLayoutEffect(() => {
        setResults(null); setMoving(false); setFailed(false)
        return () => { pending.current = null }
    }, [enabled, store, filterKey])

    const detailOpen = detailMediaId !== null
    useLayoutEffect(() => {
        if (detailOpen) return
        pending.current = null
        setResults(null); setMoving(false); setFailed(false)
    }, [detailOpen])

    const list = store.getSnapshot().list
    useLayoutEffect(() => {
        setResults(current => current && reconcileTotal(current, list))
    }, [list])

    async function run(action: (current: () => boolean) => Promise<void>) {
        if (pending.current) return
        const request = {}
        const current = () => pending.current === request
        pending.current = request
        setMoving(true); setFailed(false)
        try {
            await action(current)
        } catch {
            if (current()) setFailed(true)
        } finally {
            if (current()) {
                pending.current = null
                setMoving(false)
            }
        }
    }

    function open(row: MediaSummaryDto) {
        if (!enabled) {
            void select(row.id, row.galleryFileOffset)
            return
        }
        const { page, nextOffset } = store.getSnapshot().list
        const entries = page.data.map(entryOf)
        const index = entries.findIndex(entry => entry.key === galleryDisplayKey(row))
        if (index < 0) return
        void run(async current => {
            if (await select(row.id, row.galleryFileOffset ?? 0) && current()) {
                setResults({ entries, index, offset: nextOffset, total: page.total })
            }
        })
    }

    const disabled = blocked || moving
    const canPrevious = !!results && results.index > 0
    const canNext = !!results && (results.index + 1 < results.entries.length ||
        list.nextOffset > results.offset || list.page.hasNextPage)

    function move(step: -1 | 1) {
        if (!results || disabled || !(step === -1 ? canPrevious : canNext)) return
        void run(async current => {
            let next = results
            while (!next.entries[next.index + step]) {
                const latest = store.getSnapshot().list
                const extra = latest.nextOffset - next.offset
                if (extra > 0) {
                    const existing = new Set(next.entries.map(entry => entry.key))
                    const added = latest.page.data.slice(-extra).map(entryOf).filter(entry => !existing.has(entry.key))
                    next = { ...next, entries: [...next.entries, ...added], offset: latest.nextOffset, total: latest.page.total }
                    if (next.entries[next.index + step]) break
                }
                if (!latest.page.hasNextPage) {
                    setResults(next)
                    return
                }
                const loaded = await store.loadMore()
                if (!current()) return
                const after = store.getSnapshot().list
                if (!loaded || (after.nextOffset <= latest.nextOffset && after.page.total === latest.page.total)) {
                    setFailed(Boolean(after.moreError))
                    return
                }
                const recounted = reconcileTotal(next, after)
                if (!recounted) {
                    setResults(null)
                    return
                }
                next = recounted
            }
            const index = next.index + step
            const entry = next.entries[index]
            if (await select(entry.mediaId, entry.fileOffset ?? 0) && current()) {
                setResults({ ...next, index })
            }
        })
    }

    const entry = results?.entries[results.index]
    const currentResult = entry?.mediaId === detailMediaId
    return {
        open,
        key: currentResult ? entry?.key : undefined,
        controls: enabled && currentResult && results && (results.entries.length > 1 || canNext) ? {
            canPrevious: canPrevious && !disabled, canNext: canNext && !disabled,
            position: results.index + 1, total: results.total,
            loading: moving, failed, move,
        } : undefined,
    }
}
