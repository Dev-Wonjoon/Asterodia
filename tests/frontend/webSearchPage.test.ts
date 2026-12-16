// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanupReact, clickButton, mount, deferred } from './reactHarness'
import { SearchPage } from '@renderer/features/search/SearchPage'
import { WebGalleryPage } from '@renderer/web/WebGalleryPage'
import { toMediaUrl } from '@renderer/web/media'
import { ConfirmProvider } from '@renderer/app/providers/ConfirmProvider'
import { ToastProvider } from '@renderer/app/providers/ToastProvider'

vi.mock('@renderer/shared/api', async () => import('@renderer/web/api'))
vi.mock('@renderer/shared/utils/media', async () => import('@renderer/web/media'))
vi.mock('@renderer/features/gallery/MediaViewer', () => ({ MediaViewer: ({ mediaId, fileId, onClose }: any) => h('div', { role: 'dialog', 'aria-label': `감상 ${mediaId} ${fileId ?? ''}` }, h('button', { onClick: onClose }, '감상 닫기')) }))
const editor = vi.hoisted(() => ({ mount: vi.fn() }))
vi.mock('../../internal/webserver/web/editor.js', () => ({ mountMediaEditor: editor.mount }))
let observers: { callback: (entries: { isIntersecting: boolean }[]) => void; active: boolean }[]
beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear(); observers = []
    vi.stubGlobal('IntersectionObserver', class {
        record: typeof observers[number]
        constructor(callback: typeof observers[number]['callback'], options: IntersectionObserverInit) {
            this.record = { callback, active: false }; observers.push(this.record)
            Object.defineProperties(options.root!, {
                clientHeight: { configurable: true, value: 400 },
                scrollHeight: { configurable: true, value: 800 },
                scrollTop: { configurable: true, writable: true, value: 400 },
            })
        }
        observe() { this.record.active = true }
        disconnect() { this.record.active = false }
    })
    editor.mount.mockReset().mockImplementation((host: HTMLElement, options: any) => {
        const node = document.createElement('button'); node.textContent = '편집기 닫기'; node.onclick = options.onClose; host.append(node)
        return { destroy: () => node.remove() }
    })
})
afterEach(async () => { await cleanupReact(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve() }
async function mountWebSearch() {
    await mount(h(ConfirmProvider, null, h(ToastProvider, null, h(SearchPage, { Gallery: WebGalleryPage }))))
    await act(flush)
}
async function setup(enabled = false, animatedImport = false, catalog = { photoCount: 28 }) {
    let hidden = { hiddenPlatforms: [] as string[], hiddenTags: [] as string[] }
    const title = animatedImport ? '가져온 움짤' : '영상'
    const cover = animatedImport ? { fileId: 11, kind: 'image', detectedFormat: 'webp' } : { fileId: 11, kind: 'video' }
    const mediaFile = animatedImport ? { id: 11, title, kind: 'image', detectedFormat: 'webp', extension: 'WEBP' } : { id: 11, title, kind: 'video', duration: 2.5 }
    const fetcher = vi.fn(async (path: string, options?: RequestInit): Promise<any> => {
        const url = new URL(path, 'http://localhost'), q = url.searchParams
        const json = (data: any) => ({ ok: true, json: async () => data })
        if (url.pathname === '/api/edit/status') return json({ enabled, csrf: 'test-csrf' })
        if (url.pathname === '/api/content-filters') {
            if (options?.method === 'POST') hidden = JSON.parse(String(options.body))
            return json({ ...hidden, csrf: 'content-csrf' })
        }
        if (url.pathname === '/api/suggestions') return json([q.get('kind') === 'platform' ? 'YouTube' : q.get('kind') === 'author' ? '작가' : '여행'])
        if (url.pathname === '/api/search-suggestions') return json({ data: [{ kind: 'platform', value: 'YouTube' }], hasNextPage: false, offset: 0, revision: 1 })
        if (url.pathname.startsWith('/api/albums/') && url.pathname.endsWith('/contents')) {
            const id = Number(url.pathname.split('/')[3])
            return json({ album: { id, title: id === 1 ? '영상' : '하위 앨범', revision: 4, fileCount: 1, isUserAlbum: id !== 1, sourceKind: 'local', createdAt: 1 }, breadcrumbs: [{ id: 1, title: '영상' }, ...(id === 1 ? [] : [{ id, title: '하위 앨범' }])], data: id === 1 ? [{ kind: 'album', album: { id: 40, title: '하위 앨범', fileCount: 1, isUserAlbum: true, revision: 4, createdAt: 1 } }] : [{ kind: 'file', albumId: id, title: '내부 사진', file: { id: 41, kind: 'image', title: '내부 사진', filesize: 100, createdAt: 1 } }], total: 1, hasNextPage: false, offset: 0 })
        }
        if (url.pathname === '/api/library/1') return json({ id: 1, revision: 4, title, fileCount: 1, files: { data: [mediaFile], hasNextPage: false, total: 1 } })
        const detailId = /^\/api\/library\/(\d+)$/.exec(url.pathname)
        if (detailId) {
            const id = Number(detailId[1])
            return json({ id, revision: 4, title: id === 2 ? '묶음' : '사진 ' + (id - 3),
                fileCount: 1, files: { data: [], total: 0, hasNextPage: false } })
        }
        const expanded = q.get('expanded') === '2'
        const rows = (hidden.hiddenPlatforms.includes('YouTube') || hidden.hiddenTags.includes('여행')) && q.get('showHidden') !== '1' ? [] : [
            { id: 1, title, revision: 4, fileCount: 1, sourceKind: animatedImport ? 'local' : 'download', createdAt: 1, cover },
            ...(expanded ? Array.from({ length: 53 }, (_, i) => ({ id: 2, title: '묶음', revision: 4, sourceKind: 'local', createdAt: 1, fileCount: 53, galleryFileOffset: i, galleryFile: { id: 20 + i, title: '사진 ' + i, kind: 'image' } })) : [{ id: 2, title: '묶음', fileCount: 53, sourceKind: 'local', createdAt: 1 }]),
            ...Array.from({ length: catalog.photoCount }, (_, i) => ({ id: i + 3, title: '사진 ' + i, fileCount: 1, createdAt: 1 }))
        ]
        if (q.get('sort') === 'name') rows.sort((a, b) => (q.get('descending') === '1' ? -1 : 1) * a.title.localeCompare(b.title, 'ko'))
        const offset = Number(q.get('offset')), limit = Number(q.get('refreshCount') ?? q.get('limit'))
        const count = q.get('knownTotal')
        const fetched = rows.slice(offset, offset + limit + Number(count !== null))
        return json({
            data: fetched.slice(0, limit), total: count === null ? rows.length : Number(count),
            hasNextPage: count === null ? offset + limit < rows.length : fetched.length > limit, offset,
        })
    })
    vi.stubGlobal('fetch', fetcher)
    await mountWebSearch()
    return fetcher
}
async function input(label: string, value: string, enter = false) {
    const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value)
        node.dispatchEvent(new Event('input', { bubbles: true }))
    })
    if (enter) await act(async () => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
}
function listQuery(fetcher: Awaited<ReturnType<typeof setup>>) {
    return new URL(fetcher.mock.calls.filter(([path]) => path.startsWith('/api/library?')).at(-1)![0], 'http://localhost').searchParams
}
async function intersect() { await act(async () => { observers.findLast(item => item.active)!.callback([{ isIntersecting: true }]); await flush() }) }
it('opens search details in result order and loads the next page from the detail pane', async () => {
    const fetcher = await setup()
    await input('미디어 검색', '여행', true)
    await clickButton('영상 상세보기')
    const panel = () => document.querySelector<HTMLElement>('[data-keyboard-detail]')!
    const previous = () => panel().querySelector('[aria-label="이전 결과"]')!
    const next = () => panel().querySelector('[aria-label="다음 결과"]')!
    expect(previous().getAttribute('aria-disabled')).toBe('true')
    expect(panel().textContent).toContain('1 / 30')

    await act(async () => {
        next().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
        await flush()
    })
    expect(panel().querySelector('h3')?.textContent).toBe('묶음')
    for (let index = 2; index < 24; index++) await clickButton('다음 결과')
    expect(panel().textContent).toContain('24 / 30')
    expect(listQuery(fetcher).get('offset')).toBe('0')
    expect(listQuery(fetcher).has('knownTotal')).toBe(false)
    await clickButton('다음 결과')
    expect(listQuery(fetcher).get('offset')).toBe('24')
    expect(listQuery(fetcher).get('q')).toBe('여행')
    expect(listQuery(fetcher).get('knownTotal')).toBe('30')
    expect(panel().querySelector('h3')?.textContent).toBe('사진 22')
    await clickButton('이전 결과')
    expect(panel().querySelector('h3')?.textContent).toBe('사진 21')
    for (let index = 24; index < 30; index++) await clickButton('다음 결과')
    expect(next().getAttribute('aria-disabled')).toBe('true')
    expect(panel().textContent).toContain('30 / 30')

    await input('미디어 검색', '새 검색', true)
    expect(listQuery(fetcher).has('knownTotal')).toBe(false)
    expect(document.querySelector('[aria-label="다음 결과"]')).toBeNull()
    await clickButton('미디어 상세 닫기')
    expect(document.querySelector('[data-keyboard-detail]')).toBeNull()
    await clickButton('영상 상세보기')
    expect(panel().textContent).toContain('1 / 30')
})

it('keeps expanded files from a single album as separate search results', async () => {
    const fetcher = await setup()
    await clickButton('묶음 파일 펼치기')
    await clickButton('사진 0 상세보기')
    expect(fetcher.mock.calls.some(([path]) => path === '/api/library/2?fileOffset=0')).toBe(true)
    await clickButton('다음 결과')
    expect(fetcher.mock.calls.some(([path]) => path === '/api/library/2?fileOffset=1')).toBe(true)
    expect(document.querySelector('[data-keyboard-detail]')?.textContent).toContain('3 / 82')
})

it('recounts changed search results and updates the open detail counter', async () => {
    const catalog = { photoCount: 28 }
    const fetcher = await setup(false, false, catalog)
    await clickButton('영상 상세보기')
    for (let index = 1; index < 24; index++) await clickButton('다음 결과')
    expect(document.querySelector('[data-keyboard-detail]')?.textContent).toContain('24 / 30')

    catalog.photoCount = 24
    await clickButton('다음 결과')
    expect(listQuery(fetcher).get('refreshCount')).toBe('48')
    expect(listQuery(fetcher).has('knownTotal')).toBe(false)
    expect(document.querySelector('[data-keyboard-detail]')?.textContent).toContain('25 / 26')
    await clickButton('다음 결과')
    expect(document.querySelector('[data-keyboard-detail]')?.textContent).toContain('26 / 26')
    expect(document.querySelector('[aria-label="다음 결과"]')?.getAttribute('aria-disabled')).toBe('true')
})

it('inherits the gallery search over HTTP, carries edits into subalbums and preserves the original search on return', async () => {
    localStorage.setItem('asterodia:expanded-albums:v1', JSON.stringify([1, 2]))
    const fetcher = await setup()
    expect(listQuery(fetcher).get('albumCards')).toBe('1')
    expect(listQuery(fetcher).get('expanded')).toBe('')
    await input('미디어 검색', '기존 검색'); await act(async () => vi.advanceTimersByTimeAsync(310))
    const card = document.querySelector<HTMLElement>('article[data-album-id="1"]')!
    await act(async () => card.querySelector('[data-card-focus]')!.dispatchEvent(new MouseEvent('dblclick', { detail: 2, bubbles: true })))
    expect(document.querySelector('[aria-label="앨범 탐색기"]')).not.toBeNull()
    expect(document.querySelector<HTMLInputElement>('[aria-label="미디어 검색"]')!.value).toBe('기존 검색')
    const initialQuery = new URL(fetcher.mock.calls.filter(([path]) => path.startsWith('/api/albums/1/contents?')).at(-1)![0], 'http://localhost').searchParams
    expect(initialQuery.get('q')).toBe('기존 검색')
    await input('미디어 검색', '앨범 검색'); await act(async () => vi.advanceTimersByTimeAsync(310))
    const query = new URL(fetcher.mock.calls.filter(([path]) => path.startsWith('/api/albums/1/contents?')).at(-1)![0], 'http://localhost').searchParams
    expect(query.get('q')).toBe('앨범 검색'); expect(listQuery(fetcher).get('q')).toBe('기존 검색')
    await act(async () => document.querySelector('[data-explorer-key="album:40"]')!.dispatchEvent(new MouseEvent('dblclick', { detail: 2, bubbles: true })))
    const childQuery = new URL(fetcher.mock.calls.filter(([path]) => path.startsWith('/api/albums/40/contents?')).at(-1)![0], 'http://localhost').searchParams
    expect(childQuery.get('q')).toBe('앨범 검색')
    expect(document.querySelector('[data-explorer-key="file:41"] img')?.getAttribute('src')).toBe('/api/files/41/thumbnail')
    await clickButton('갤러리')
    expect(document.querySelector('[aria-label="앨범 탐색기"]')).toBeNull()
    expect(document.querySelector<HTMLInputElement>('[aria-label="미디어 검색"]')!.value).toBe('기존 검색')
})
it('manages shared hidden sites and tags from an empty list and refreshes the web gallery after saving', async () => {
    const fetcher = await setup()
    await clickButton('숨김 관리')
    expect(document.querySelector('[aria-label="숨길 사이트"]')).not.toBeNull()
    async function add(label: string, value: string) {
        await input(label, value)
        await act(async () => { document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush() })
    }
    await add('숨길 사이트', 'YouTube')
    const post = fetcher.mock.calls.find(([, options]) => options?.method === 'POST')!
    expect(post[1]?.headers).toEqual({ 'Content-Type': 'application/json', 'X-Asterodia-CSRF': 'content-csrf' })
    expect(JSON.parse(String(post[1]?.body))).toEqual({ hiddenPlatforms: ['YouTube'], hiddenTags: [] })
    expect(document.querySelector('[aria-label="YouTube 숨김 해제"]')).not.toBeNull()
    expect(document.querySelectorAll('article')).toHaveLength(0)
    await act(async () => { document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); await flush() })
    expect(listQuery(fetcher).get('showHidden')).toBe('1')
    expect(document.querySelectorAll('article')).toHaveLength(8)
    await act(async () => { document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); await flush() })
    await add('숨길 태그', '여행')
    await clickButton('YouTube ×'); await act(flush)
    expect(document.querySelectorAll('article')).toHaveLength(0)
    await clickButton('여행 ×'); await act(flush)
    expect(document.querySelectorAll('article')).toHaveLength(8)
    await clickButton('숨김 관리')
    expect(document.querySelector('[aria-label="숨길 사이트"]')).toBeNull()
})
it('renders the shared desktop search fields and compact card structure with HTTP media URLs', async () => {
    await setup()
    expect(document.querySelectorAll('input')).toHaveLength(4)
    const card = document.querySelector('article')!
    expect(card.className).toContain('bg-[var(--bg-sidebar)]')
    expect(card.querySelector('img')!.getAttribute('src')).toBe('/api/files/11/thumbnail')
    expect(card.textContent).toContain('다운로드 묶음'); expect(card.textContent).toContain('파일 1개')
    expect(card.querySelector('[aria-label="영상 더보기"]')!.textContent).toBe('')
    expect(document.body.textContent).not.toContain('모든 항목을 불러왔습니다.')
    await clickButton('감상하기'); expect(document.querySelector('[aria-label="감상 1 "]')).not.toBeNull()
    await clickButton('감상 닫기'); await clickButton('영상 상세보기')
    expect(document.querySelector('[aria-label="파일 페이지"]')).not.toBeNull()
})
it('applies and remembers the web gallery layout and server sort through pagination and remount', async () => {
    const fetcher = await setup()
    await input('미디어 검색', '사진'); await act(async () => vi.advanceTimersByTimeAsync(310))
    await clickButton('카드 보기'); await clickButton('자세히 보기')
    expect(document.querySelector('[data-gallery-details-heading]')).not.toBeNull()
    expect(document.querySelector('article')?.hasAttribute('data-gallery-details')).toBe(true)
    expect(listQuery(fetcher).get('details')).toBe('1')
    expect(listQuery(fetcher).get('q')).toBe('사진')

    async function chooseOrder(label: string) {
        await clickButton('정렬')
        const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(button => button.textContent === label)!
        await act(async () => option.click())
    }
    await chooseOrder('이름')
    expect(listQuery(fetcher).get('sort')).toBe('name')
    expect(listQuery(fetcher).get('descending')).toBe('0')
    expect(document.querySelector('article')?.getAttribute('data-album-id')).toBe('2')
    await chooseOrder('내림차순')
    expect(listQuery(fetcher).get('descending')).toBe('1')
    expect(document.querySelector('article')?.getAttribute('data-album-id')).toBe('1')
    await intersect()
    expect(listQuery(fetcher).get('offset')).toBe('24')
    expect(listQuery(fetcher).get('sort')).toBe('name')
    expect(listQuery(fetcher).get('descending')).toBe('1')
    expect(listQuery(fetcher).get('details')).toBe('1')

    await cleanupReact()
    await mountWebSearch()
    expect(document.querySelector('button[aria-label="자세히 보기"]')).not.toBeNull()
    expect(listQuery(fetcher).get('details')).toBe('1')
    expect(listQuery(fetcher).get('sort')).toBe('name')
    expect(listQuery(fetcher).get('descending')).toBe('1')
    await clickButton('자세히 보기'); await clickButton('카드 보기')
    expect(listQuery(fetcher).has('details')).toBe(false)
    expect(document.querySelector('[data-gallery-details]')).toBeNull()
})
it('applies separate tag, platform and author fields, AND/OR mode and reset through HTTP', async () => {
    const fetcher = await setup()
    await input('태그 추가', '여행', true); await input('태그 추가', '풍경', true)
    await clickButton('AND'); await input('플랫폼 추가', 'YouTube', true); await input('작성자 추가', '작가', true)
    const query = listQuery(fetcher)
    expect(query.getAll('tag')).toEqual(['여행', '풍경']); expect(query.get('tagMode')).toBe('or')
    expect(query.getAll('platform')).toEqual(['YouTube']); expect(query.getAll('author')).toEqual(['작가'])
    expect(fetcher.mock.calls.some(([path]) => path.startsWith('/api/suggestions?') && path.includes('kind=platform'))).toBe(true)
    await clickButton('초기화')
    expect(listQuery(fetcher).getAll('tag')).toEqual([]); expect(listQuery(fetcher).getAll('platform')).toEqual([]); expect(listQuery(fetcher).getAll('author')).toEqual([])
})
it('turns a platform recommendation into a removable filter and carries it into later searches', async () => {
    const fetcher = await setup()
    await input('미디어 검색', 'You')
    await act(async () => { await vi.advanceTimersByTimeAsync(60) })
    await act(async () => document.querySelector<HTMLButtonElement>('[role=option]')!.click())
    expect(listQuery(fetcher).get('platform')).toBe('YouTube')
    expect(document.querySelector<HTMLInputElement>('[aria-label="미디어 검색"]')!.value).toBe('')
    await input('미디어 검색', '영상')
    await act(async () => { await vi.advanceTimersByTimeAsync(310) })
    expect(listQuery(fetcher).get('q')).toBe('영상'); expect(listQuery(fetcher).get('platform')).toBe('YouTube')
})
it('uses the common gallery store and observer to append expanded files without a completion footer', async () => {
    const fetcher = await setup()
    expect(document.querySelectorAll('article')).toHaveLength(8)
    await clickButton('묶음 파일 펼치기')
    await intersect(); expect(listQuery(fetcher).get('offset')).toBe('24')
    await intersect(); expect(listQuery(fetcher).get('offset')).toBe('48')
    await intersect(); expect(listQuery(fetcher).get('offset')).toBe('72')
    expect(document.querySelectorAll('article')).toHaveLength(8)
    expect(document.body.textContent).not.toContain('개 항목')
    expect(document.body.textContent).not.toContain('모든 항목을 불러왔습니다.')
    expect([...document.querySelectorAll('button')].some(node => node.textContent === '더 불러오기')).toBe(false)
})
it('retains cards on an append failure, stops automatic retries and allows a manual retry', async () => {
    const fetcher = await setup(); fetcher.mockRejectedValueOnce(new Error('offline'))
    await intersect(); expect(document.querySelectorAll('article')).toHaveLength(8)
    expect(observers.some(item => item.active)).toBe(false)
    await clickButton('다시 시도'); expect(document.querySelectorAll('article')).toHaveLength(8)
    expect(listQuery(fetcher).get('offset')).toBe('24')
})
it('opens the correct card video in the editor while keeping its menu unmounted', async () => {
    const fetcher = await setup(true)
    await clickButton('영상 더보기'); await clickButton('GIF, WebP로 만들기')
    expect(fetcher.mock.calls.some(([path]) => path === '/api/library/1?fileOffset=0')).toBe(true)
    expect(editor.mount.mock.lastCall![1].file).toEqual(expect.objectContaining({ id: 11, src: '/api/files/11/content' }))
    expect(editor.mount.mock.lastCall![1].reveal).toBeUndefined()
    expect(document.querySelector('[role=menu]')).toBeNull()
    await clickButton('편집기 닫기'); await clickButton('메뉴'); await clickButton('GIF, WebP로 만들기')
    expect(editor.mount.mock.lastCall![1].file).toBeUndefined()
})
it('opens an imported animation from the web card when editing is enabled', async () => {
    const fetcher = await setup(true, true)
    await clickButton('가져온 움짤 더보기'); await clickButton('GIF·WebP 편집')
    expect(fetcher.mock.calls.some(([path]) => path === '/api/library/1?fileOffset=0')).toBe(true)
    expect(editor.mount.mock.lastCall![1].file).toMatchObject({ id: 11, kind: 'image', detectedFormat: 'webp', src: '/api/files/11/content' })
})
it('keeps animation editing out of the read-only web card', async () => {
    await setup(false, true)
    await clickButton('가져온 움짤 더보기')
    expect(document.querySelector('[role=menu]')?.textContent).not.toContain('GIF·WebP 편집')
})
it('ignores a pending source request after the search filters change', async () => {
    const fetcher = await setup(true), pending = deferred<any>()
    fetcher.mockReturnValueOnce(pending.promise)
    await clickButton('영상 더보기'); await clickButton('GIF, WebP로 만들기')
    await input('태그 추가', '여행', true)
    await act(async () => pending.resolve({ ok: true, json: async () => ({ id: 1, revision: 4, fileCount: 1, files: { data: [{ id: 11, kind: 'video' }] } }) }))
    expect(editor.mount).not.toHaveBeenCalled()
})
it('never turns a PC path or arbitrary URL into a browser media source', () => {
    expect(toMediaUrl('C:/private/video.mp4')).toBeNull(); expect(toMediaUrl('https://example.com/file')).toBeNull()
    expect(toMediaUrl('/api/files/11/content')).toBe('/api/files/11/content')
})
