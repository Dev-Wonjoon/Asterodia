// @vitest-environment happy-dom
import { act, createElement as h, useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useThumbnailPriority } from '@renderer/features/gallery/useThumbnailPriority'
import { cleanupReact, mount } from './reactHarness'

afterEach(async () => { await cleanupReact(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('prioritizes intersecting cards and checks those queued until their thumbnails are ready', async () => {
    vi.useFakeTimers()
    let scrolled = false
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.id === 'viewport') return new DOMRect(0, 0, 300, 300)
        if (this.dataset.thumbnailFileId === '7') return new DOMRect(0, scrolled ? -200 : 50, 100, 100)
        if (this.dataset.thumbnailMediaId === '9') return new DOMRect(0, scrolled ? 50 : 500, 100, 100)
        return new DOMRect()
    })
    const fetcher = vi.fn((_url: string, _options: RequestInit) => Promise.resolve({
        ok: true, json: () => Promise.resolve({ pending: [], ready: [] }),
    }))
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ pending: [7], ready: [] }) })
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ pending: [], ready: [7] }) })
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ pending: [], ready: [99], covers: [{ mediaId: 9, fileId: 99 }] }) })
    vi.stubGlobal('fetch', fetcher)
    const ready = vi.fn(), items: unknown[] = []
    function Gallery() {
        const grid = useRef<HTMLDivElement>(null), viewport = useRef<HTMLDivElement>(null)
        useThumbnailPriority(grid, viewport, items, '0,1', true, ready)
        return h('div', { id: 'viewport', ref: viewport }, h('div', { ref: grid },
            h('article', { 'data-thumbnail-file-id': 7 }), h('article', { 'data-thumbnail-media-id': 9 })))
    }
    await mount(h(Gallery))
    await act(async () => vi.advanceTimersByTimeAsync(200))
    const body = (index: number) => JSON.parse(String(fetcher.mock.calls[index][1].body))
    expect(body(0)).toEqual({ fileIds: [7], mediaIds: [] })
    await act(async () => vi.advanceTimersByTimeAsync(12_000))
    expect(body(1)).toEqual({ fileIds: [7], mediaIds: [] })
    expect(ready).toHaveBeenCalledExactlyOnceWith([7], [])
    await act(async () => vi.advanceTimersByTimeAsync(12_000))
    expect(fetcher).toHaveBeenCalledTimes(2)

    scrolled = true
    document.getElementById('viewport')!.dispatchEvent(new Event('scroll'))
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(body(2)).toEqual({ fileIds: [], mediaIds: [9] })
    expect(ready).toHaveBeenLastCalledWith([], [{ mediaId: 9, fileId: 99 }])
})
