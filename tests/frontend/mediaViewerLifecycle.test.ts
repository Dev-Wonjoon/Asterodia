// @vitest-environment happy-dom
import { StrictMode, act, createElement as h, useCallback, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AlbumExplorer } from '@renderer/features/gallery/AlbumExplorer'
import { MediaViewer } from '@renderer/features/gallery/MediaViewer'
import { cleanupReact, clickButton, mount } from './reactHarness'

const api = vi.hoisted(() => ({ sequence: vi.fn(), readFile: vi.fn(), get: vi.fn(), edit: vi.fn(), exploreAlbum: vi.fn(), searchSuggest: vi.fn() }))
const getContentFilters = vi.hoisted(() => vi.fn())
vi.mock('@renderer/shared/api', () => ({ getApi: () => ({ media: api, getContentFilters }) }))
beforeEach(() => {
    vi.resetAllMocks()
    api.sequence.mockResolvedValue({ ok: true, data: { ids: [7], title: '앨범', revision: 1 } })
    api.readFile.mockResolvedValue({ ok: true, data: { id: 7, kind: 'image', filepath: 'C:/fixture/image.jpg', thumbnailPath: null, previewPath: null } })
    api.searchSuggest.mockResolvedValue({ ok: true, data: { data: [], hasNextPage: false, revision: 1 } })
    getContentFilters.mockResolvedValue({ hiddenPlatforms: [], hiddenTags: [] })
})
afterEach(async () => { await cleanupReact(); document.body.replaceChildren(); document.body.style.overflow = ''; vi.restoreAllMocks() })

it('keeps the viewer open after StrictMode effect cleanup and closes only on user action', async () => {
    const onClose = vi.fn()
    function Host() {
        const [open, setOpen] = useState(false)
        const close = useCallback(() => { onClose(); setOpen(false) }, [])
        return h('div', null, h('button', { onClick: () => setOpen(true) }, '감상하기'), open && h(MediaViewer, { mediaId: 9, onClose: close }))
    }
    await mount(h(StrictMode, null, h(Host)))
    await clickButton('감상하기')
    expect(document.querySelectorAll('.sb-viewer')).toHaveLength(1)
    expect(document.querySelector<HTMLDialogElement>('.sb-viewer')?.open).toBe(true)
    expect(document.querySelector('.sbv-image')).not.toBeNull()
    expect(document.querySelector('.sbv-favorite')).toBeNull()
    expect(document.body.style.overflow).toBe('hidden')
    expect(onClose).not.toHaveBeenCalled()
    await clickButton('닫기 · Esc')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(onClose).toHaveBeenCalledOnce()
    expect(document.querySelector('.sb-viewer')).toBeNull()
    expect(document.body.style.overflow).toBe('')
    await clickButton('감상하기')
    expect(document.querySelector<HTMLDialogElement>('.sb-viewer')?.open).toBe(true)
    expect(onClose).toHaveBeenCalledOnce()
})

it('persists the viewed photo favorite against its owner revision and keeps the viewer open when notifying the explorer', async () => {
    const onClose = vi.fn(), onChanged = vi.fn()
    api.readFile.mockResolvedValue({ ok: true, data: { id: 7, mediaId: 42, kind: 'image', isFavorite: false, filepath: 'C:/fixture/photo.jpg' } })
    api.get.mockResolvedValueOnce({ ok: true, data: { revision: 5 } }).mockResolvedValueOnce({ ok: true, data: { revision: 6 } })
    api.edit.mockResolvedValue({ ok: true, data: {} })
    function Host() {
        const [edits, setEdits] = useState(0)
        return h(MediaViewer, { mediaId: 9, fileId: 7, onClose, onFavoriteChanged: () => { onChanged(); setEdits(edits + 1) } })
    }
    await mount(h(Host))
    const dialog = document.querySelector('.sb-viewer')!
    await clickButton('즐겨찾기 추가')
    expect(api.get).toHaveBeenCalledExactlyOnceWith({ mediaId: 42, fileLimit: 1, fileOffset: 0 })
    expect(api.edit).toHaveBeenCalledExactlyOnceWith({ mediaId: 42, expectedRevision: 5, favoriteFileId: 7, isFavorite: true })
    expect(onChanged).toHaveBeenCalledOnce()
    expect(document.querySelector('.sb-viewer')).toBe(dialog)
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true })))
    expect(api.edit).toHaveBeenLastCalledWith({ mediaId: 42, expectedRevision: 6, favoriteFileId: 7, isFavorite: false })
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(api.sequence).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
})

it('reloads the album’s file stars when closing the viewer after a favorite change', async () => {
    const onChanged = vi.fn()
    const album = { id: 9, title: '앨범', isUserAlbum: true, fileCount: 1, revision: 1 }
    const file = { id: 7, mediaId: 42, title: '사진', kind: 'image', filepath: 'C:/fixture/photo.jpg', isFavorite: false }
    api.exploreAlbum.mockImplementation(async () => ({ ok: true, data: { album, breadcrumbs: [album],
        data: [{ kind: 'file', albumId: 9, title: file.title, file: { ...file } }], total: 1, hasNextPage: false, offset: 0 } }))
    api.readFile.mockImplementation(async () => ({ ok: true, data: { ...file } }))
    api.get.mockResolvedValue({ ok: true, data: { revision: 5 } })
    api.edit.mockImplementation(async ({ isFavorite }) => { file.isFavorite = isFavorite; return { ok: true, data: {} } })
    await mount(h(AlbumExplorer, { mediaId: 9, onClose: vi.fn(), onChanged, fileFavorites: true }))
    const row = () => document.querySelector<HTMLElement>('[data-explorer-key="file:7"]')!
    const star = () => row().querySelector('button[aria-pressed]')
    expect(star()?.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { row().focus(); row().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await clickButton('즐겨찾기 추가')
    expect(onChanged).toHaveBeenCalledOnce()
    expect(api.exploreAlbum).toHaveBeenCalledOnce()
    await clickButton('닫기 · Esc')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.exploreAlbum).toHaveBeenCalledTimes(2)
    expect(star()?.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(row())
})

it('releases a viewer on unmount without requesting that its parent close again', async () => {
    const onClose = vi.fn()
    const unmount = await mount(h(MediaViewer, { mediaId: 9, onClose }))
    await unmount()
    expect(onClose).not.toHaveBeenCalled()
    expect(document.querySelector('.sb-viewer')).toBeNull()
    expect(document.body.style.overflow).toBe('')
})

it.each(['audio', 'video'])('starts %s after one viewing click, including StrictMode cleanup', async kind => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    api.readFile.mockResolvedValue({ ok: true, data: { id: 7, kind, filepath: 'C:/fixture/media', thumbnailPath: 'C:/cover.jpg', previewPath: null } })
    function Host() {
        const [open, setOpen] = useState(false)
        const close = useCallback(() => setOpen(false), [])
        return h('div', null, h('button', { onClick: () => setOpen(true) }, '감상하기'), open && h(MediaViewer, { mediaId: 9, onClose: close }))
    }
    await mount(h(StrictMode, null, h(Host)))
    expect(play).not.toHaveBeenCalled()
    await clickButton('감상하기')
    expect(document.querySelectorAll('.sb-viewer')).toHaveLength(1)
    expect(document.querySelector('.sb-player .sbp-controls')).not.toBeNull()
    expect(play).toHaveBeenCalledOnce()
})
