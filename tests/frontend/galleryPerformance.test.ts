import { expect, it, vi } from 'vitest'
import { createGalleryStore } from '@renderer/features/gallery/galleryStore'
import { deferred } from './reactHarness'

const ok = (data: any) => ({ ok: true as const, data })
const row = (id: number, revision = 4) => ({ id, revision, title: `album ${id}`, fileCount: 2, managedFileCount: 2, isFavorite: false, cover: null })

it('sends tags in one batch without per-album reads, keeps partial failures, and releases controls before reconciliation', async () => {
    const pending = deferred<any>()
    const api = { list: vi.fn().mockResolvedValueOnce(ok({ data: [row(1), row(2)], total: 2, hasNextPage: false })).mockReturnValue(pending.promise),
        get: vi.fn(), edit: vi.fn(), bulkEdit: vi.fn(async () => ok({ updated: [{ mediaId: 1, revision: 5 }], failed: [{ mediaId: 2, error: { code: 'REVISION_CONFLICT', message: 'stale', context: {} } }] })) }
    const store = createGalleryStore(api as any)
    await store.refresh()
    const result = await store.bulk([{ mediaId: 1, revision: 4 }, { mediaId: 2, revision: 4 }], { kind: 'tags', names: ['shared'], remove: false }, vi.fn())
    expect(api.bulkEdit).toHaveBeenCalledExactlyOnceWith({ selection: [{ mediaId: 1, revision: 4 }, { mediaId: 2, revision: 4 }], addTags: ['shared'] })
    expect(api.get).not.toHaveBeenCalled(); expect(api.edit).not.toHaveBeenCalled()
    expect(result?.succeeded).toEqual([1]); expect(result?.failed.map(item => item.mediaId)).toEqual([2])
    expect(store.getSnapshot().list.page.data[0].revision).toBe(5)
    expect(store.getSnapshot().busy).toBe(false)
    pending.resolve(ok({ data: [row(1, 5), row(2, 6)], total: 2, hasNextPage: false }))
})

it('bounds large batches and stops remaining writes after an unknown transport outcome', async () => {
    const api = { list: vi.fn(async () => ok({ data: [], total: 0, hasNextPage: false })),
        bulkEdit: vi.fn(async (request: any) => ok({ updated: request.selection.map((item: any) => ({ mediaId: item.mediaId, revision: item.revision + 1 })), failed: [] })) }
    const store = createGalleryStore(api as any), selection = Array.from({ length: 401 }, (_, i) => ({ mediaId: i + 1, revision: 4 }))
    const progress = vi.fn()
    expect((await store.bulk(selection, { kind: 'tags', names: ['old'], remove: true }, progress))?.succeeded).toHaveLength(401)
    expect(api.bulkEdit.mock.calls.map(([value]) => value.selection.length)).toEqual([200, 200, 1])
    expect(api.bulkEdit.mock.calls[0][0].removeTags).toEqual(['old'])
    api.bulkEdit.mockReset().mockRejectedValueOnce(new Error('lost response'))
    expect((await store.bulk(selection, { kind: 'tags', names: ['new'], remove: false }, vi.fn()))?.failed).toHaveLength(401)
    expect(api.bulkEdit).toHaveBeenCalledOnce(); expect(store.getSnapshot().needsRefresh).toBe(true)
})

it('removes a confirmed file from every visible album before the next list response', async () => {
    const pending = deferred<any>(), file = { id: 10, mediaId: 1, kind: 'image', storageKind: 'app_managed' }
    const api = { list: vi.fn().mockResolvedValueOnce(ok({ data: [
        { ...row(1), galleryFile: file }, { ...row(1), galleryFile: { ...file, id: 11 } }, { ...row(2), isUserAlbum: true, galleryFile: file }
    ], total: 3, hasNextPage: false })).mockReturnValue(pending.promise),
        unregisterFiles: vi.fn(async () => ok({ mediaId: 1, parentRemoved: false, revision: 5, removedFileIds: [10], remainingFileCount: 1, removedManagedFileCount: 1 })) }
    const store = createGalleryStore(api as any)
    await store.refresh()
    expect(await store.unregisterFiles({ mediaId: 1, expectedRevision: 4, fileIds: [10] })).toBe(true)
    const snapshot = store.getSnapshot()
    expect(snapshot.list.page.data.map(item => item.galleryFile?.id)).toEqual([11])
    expect(snapshot.list.page.data[0]).toMatchObject({ fileCount: 1, managedFileCount: 1, revision: 5 })
    expect(snapshot.list.nextOffset).toBe(1); expect(snapshot.busy).toBe(false)
    pending.resolve(ok({ data: snapshot.list.page.data, total: 1, hasNextPage: false }))
})

it('refreshes linked album covers without list reloads and ignores metadata overtaken by a page request', async () => {
    const pending = deferred<any>()
    const api = { list: vi.fn().mockResolvedValueOnce(ok({ data: Array.from({ length: 24 }, (_, i) => row(i + 2)), total: 25, hasNextPage: true }))
        .mockResolvedValueOnce(ok({ data: [row(26)], total: 25, hasNextPage: false })),
        metadata: vi.fn().mockResolvedValueOnce(ok({ media: [{ ...row(2), cover: { fileId: 10, path: 'new-thumb', kind: 'image' } }], files: [] })).mockReturnValue(pending.promise) }
    const store = createGalleryStore(api as any, { expandAlbums: true })
    await store.refresh(); await store.refreshMetadata([1])
    expect(api.metadata).toHaveBeenCalledWith({ mediaIds: Array.from({ length: 24 }, (_, i) => i + 2), fileIds: [], changedMediaIds: [1] })
    expect(api.list).toHaveBeenCalledOnce(); expect(store.getSnapshot().list.page.data[0].cover?.path).toBe('new-thumb')
    const old = store.refreshMetadata([1])
    await store.loadMore()
    pending.resolve(ok({ media: [{ ...row(2), title: 'stale' }], files: [] }))
    expect(await old).toBe(false); expect(store.getSnapshot().list.page.data.map(item => item.id)).toEqual(Array.from({ length: 25 }, (_, i) => i + 2))
    expect(store.getSnapshot().list.page.data[0].title).toBe('album 2')
})

it('expands and collapses among 2,400 loaded cards with one snapshot request and resumes pagination at the real offset', async () => {
    const originals = Array.from({ length: 2400 }, (_, i) => row(i + 1))
    const album = originals[1200]
    const files = Array.from({ length: 53 }, (_, i) => ({ ...album, galleryFileOffset: i, galleryFile: { id: 10000 + i } }))
    const expanded = [...originals.slice(0, 1200), ...files, ...originals.slice(1201)]
    const api = { list: vi.fn(async (req: any) => {
        const rows = req.expandedMediaIds.includes(album.id) ? expanded : originals
        const count = req.refreshCount ?? req.limit
        return ok({ data: rows.slice(req.offset, req.offset + count), total: rows.length, offset: req.offset, hasNextPage: req.offset + count < rows.length })
    }) }
    const store = createGalleryStore(api as any, { expandAlbums: true, albumCards: true, sort: 'tag', descending: false, details: true })
    await store.refresh()
    while (store.getSnapshot().list.page.hasNextPage) await store.loadMore()
    expect(store.getSnapshot().list.page.data).toHaveLength(2400)
    api.list.mockClear()
    expect(await store.toggleAlbum(album.id)).toBe(true)
    expect(api.list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ refreshCount: 2400, limit: 24, offset: 0, expandedMediaIds: [album.id], sort: 'tag', descending: false, details: true }))
    expect(store.getSnapshot().list.page.data).toEqual(expanded.slice(0, 2400))
    await store.loadMore()
    expect(api.list.mock.lastCall![0]).toMatchObject({ offset: 2400, limit: 24 })
    expect(api.list.mock.lastCall![0].refreshCount).toBeUndefined()
    expect(store.getSnapshot().list.page.data).toEqual(expanded.slice(0, 2424))
    api.list.mockClear()
    expect(await store.toggleAlbum(album.id)).toBe(true)
    expect(api.list).toHaveBeenCalledOnce()
    expect(api.list.mock.lastCall![0]).toMatchObject({ refreshCount: 2372, offset: 0, expandedMediaIds: [] })
    expect(store.getSnapshot().list.nextOffset).toBe(2372)
    expect(store.getSnapshot().list.page.data).toEqual(originals.slice(0, 2372))
})

it('bounds refresh snapshots while ordinary scrolling still requests 24 cards', async () => {
    const items = Array.from({ length: 10008 }, (_, i) => row(i + 1))
    const api = { list: vi.fn(async (req: any) => {
        const count = req.refreshCount ?? req.limit
        return ok({ data: items.slice(req.offset, req.offset + count), offset: req.offset, total: items.length, hasNextPage: req.offset + count < items.length })
    }) }
    const store = createGalleryStore(api as any, { expandAlbums: true })
    await store.refresh()
    while (store.getSnapshot().list.page.hasNextPage) await store.loadMore()
    expect(api.list.mock.calls.every(([req]) => req.limit === 24 && req.refreshCount === undefined)).toBe(true)
    api.list.mockClear(); await store.refresh()
    expect(api.list.mock.calls.map(([req]) => req.offset)).toEqual([0, 10000])
    expect(api.list.mock.calls[0][0].refreshCount).toBe(10000)
    expect(store.getSnapshot().list.page.data).toEqual(items)
    // The library shrinks between snapshot chunks. The rebased result must
    // restart reconciliation, not append duplicate or already removed cards.
    api.list.mockResolvedValueOnce(ok({ data: items.slice(0, 10000), offset: 0, total: items.length, hasNextPage: true }))
        .mockResolvedValueOnce(ok({ data: items.slice(0, 5000), offset: 0, total: 5000, hasNextPage: false }))
        .mockResolvedValueOnce(ok({ data: items.slice(0, 5000), offset: 0, total: 5000, hasNextPage: false }))
    await store.refresh()
    expect(store.getSnapshot().list.page.data).toEqual(items.slice(0, 5000))
    expect(store.getSnapshot().list.nextOffset).toBe(5000)
})
