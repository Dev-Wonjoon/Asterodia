// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DuplicateFile } from '@contracts/media-v2'
import { DuplicateMediaView } from '@renderer/features/gallery/DuplicateMediaView'
import { GalleryToolbar } from '@renderer/features/gallery/GalleryToolbar'
import { cleanupReact, clickButton, deferred, mount } from './reactHarness'

const mocks = vi.hoisted(() => ({ find: vi.fn(), remove: vi.fn(), confirm: vi.fn() }))
vi.mock('@renderer/shared/api', () => ({ getApi: () => ({ media: { findDuplicates: mocks.find, removeDuplicates: mocks.remove } }) }))
vi.mock('@renderer/shared/hooks/useConfirm', () => ({ useConfirm: () => ({ confirm: mocks.confirm }) }))

const file = (id: number, storageKind: DuplicateFile['storageKind'], shared = false): DuplicateFile => ({
    fileId: id, mediaId: id, revision: 5, path: `C:/test/copy-${id}.png`, title: `Copy ${id}`, previewPath: '',
    albums: id === 2 ? ['여행'] : [], storageKind, shared,
})
const result = { ok: true, data: { skipped: 1, groups: [{ hash: 'test-hash', size: 32, files: [file(1, 'app_managed', true), file(2, 'app_managed'), file(3, 'external_reference')] }] } }

beforeEach(() => {
    vi.resetAllMocks()
    mocks.find.mockResolvedValue(result)
    mocks.remove.mockResolvedValue({ ok: true, data: { removed: 2 } })
    mocks.confirm.mockResolvedValue(true)
})
afterEach(cleanupReact)

it('offers duplicate media search in the gallery action menu', async () => {
    const open = vi.fn()
    const noop = () => {}
    await mount(h(GalleryToolbar, {
        count: 0, disabled: false, actionDisabled: false, importDisabled: false, canImport: true, hasImportResult: false, editorDisabled: false,
        onOpenEditor: noop, onImport: noop, onRecentImport: noop, onFindDuplicates: open, onSelectAll: noop, onClear: noop, onRefresh: noop,
        galleryView: 'all', showAlbumFiles: false, viewDisabled: false, onViewChange: noop, onShowAlbumFilesChange: noop,
    }))
    await clickButton('메뉴')
    await clickButton('중복 미디어 찾기')
    expect(open).toHaveBeenCalledOnce()
})

it('requires a retained file, confirms each removal policy and submits only selected copies', async () => {
    const changed = vi.fn()
    const onBusyChange = vi.fn()
    await mount(h(DuplicateMediaView, { showHidden: false, busy: false, onClose: vi.fn(), onChanged: changed, onBusyChange }))
    expect(mocks.find.mock.calls[0][0]).toBe(false)
    expect(document.body.textContent).toContain('읽을 수 없어 건너뛴 파일 1개')
    expect(document.body.textContent).toContain('포함된 앨범 — 여행')
    const keep = document.querySelector<HTMLInputElement>('input[type="radio"]')!
    const copies = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(copies).toHaveLength(2)
    expect(copies.every(copy => copy.disabled)).toBe(true)
    await act(async () => { keep.click() })
    await act(async () => { copies.forEach(copy => copy.click()) })
    mocks.confirm.mockResolvedValueOnce(false)
    await clickButton('선택한 복사본 정리 (2)')
    expect(mocks.remove).not.toHaveBeenCalled()
    await clickButton('선택한 복사본 정리 (2)')
    const { message } = mocks.confirm.mock.lastCall![0]
    expect(message).toContain('실제 파일 삭제: 1개')
    expect(message).toContain('등록 해제 — 원본 파일 유지: 1개')
    expect(message).toContain('앨범에서도 제거')
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ hash: 'test-hash', keep: { fileId: 1, revision: 5, storageKind: 'app_managed' },
        remove: [{ fileId: 2, revision: 5, storageKind: 'app_managed' }, { fileId: 3, revision: 5, storageKind: 'external_reference' }] })
    expect(changed).toHaveBeenCalledOnce()
    expect(onBusyChange).toHaveBeenLastCalledWith(false)
    expect(mocks.find).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('파일 2개의 정리 요청을 처리했습니다.')
})

it('aborts a running scan when the review screen closes', async () => {
    const pending = deferred<typeof result>()
    mocks.find.mockReturnValueOnce(pending.promise)
    const unmount = await mount(h(DuplicateMediaView, { showHidden: true, busy: false, onClose: vi.fn(), onChanged: vi.fn(), onBusyChange: vi.fn() }))
    const [showHidden, signal] = mocks.find.mock.calls[0]
    expect(showHidden).toBe(true)
    await unmount()
    expect((signal as AbortSignal).aborted).toBe(true)
    await act(async () => { pending.resolve(result) })
})
