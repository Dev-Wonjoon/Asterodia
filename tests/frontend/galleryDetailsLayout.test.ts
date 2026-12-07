// @vitest-environment happy-dom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Fragment, act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { GalleryCard, galleryGridClass } from '@renderer/features/gallery/GalleryCard'
import { GalleryDetailCells, GalleryDetailsHeading, detailColumns, galleryCompactDate, galleryDate } from '@renderer/features/gallery/GalleryDetailCells'
import { GalleryDownloadCard } from '@renderer/features/gallery/GalleryDownloadCard'
import { GalleryCardActions } from '@renderer/features/gallery/GalleryCardActions'
import { ActionButton } from '@renderer/shared/components/ui/ActionButton'
import { PlatformFavicon } from '@renderer/features/gallery/PlatformFavicon'
import { cleanupReact, mount } from './reactHarness'

vi.mock('@renderer/shared/api', () => ({ getApi: () => ({}) }))
vi.mock('@renderer/shared/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }))

afterEach(async () => { await cleanupReact(); document.querySelector('[data-gallery-css-test]')?.remove() })

it('applies card width caps only to cards, including while a download row is present', async () => {
    const css = document.createElement('style')
    css.dataset.galleryCssTest = ''
    const source = resolve(process.cwd(), 'frontend/src/styles/action-display.css')
    css.textContent = readFileSync(existsSync(source) ? source : resolve(process.cwd(), 'src/styles/action-display.css'), 'utf8')
    document.head.append(css)
    const media = { id: 1, title: 'album', sourceKind: 'download', fileCount: 2, createdAt: 0 } as any
    const card = (details: boolean) => h(GalleryCard, { media, details, previewPath: null, onView: vi.fn(), onDetails: vi.fn(), children: h('div') })
    await mount(h('div', { className: galleryGridClass }, h(GalleryDetailsHeading, { sort: 'tag', descending: false, onSort: vi.fn() }),
        h('div', { 'data-gallery-key': 'details', style: { width: '100%' } }, card(true)),
        h('div', { 'data-gallery-key': 'cards', style: { width: 320 } }, card(false)),
        h('div', { 'data-gallery-key': 'download' }, h(GalleryDownloadCard, { details: true, job: { id: 'job', title: 'pending', url: 'https://youtube.com/test', state: 'running' } as any, selected: false, disabled: false, cancelling: false, onOpen: vi.fn(), onCancel: vi.fn() }))))
    const row = document.querySelector<HTMLElement>('[data-gallery-key="details"] article')!
    const heading = document.querySelector<HTMLElement>('[data-gallery-details-heading]')!
    expect(getComputedStyle(row).maxWidth).not.toBe('320px')
    expect(getComputedStyle(document.querySelector('[data-gallery-key="cards"] article')!).maxWidth).toBe('320px')
    expect(getComputedStyle(document.querySelector('[data-gallery-key="download"] article')!).maxWidth).not.toBe('320px')
    expect(row.style.gridTemplateColumns).toBe(detailColumns)
    expect(heading.style.gridTemplateColumns).toBe(row.style.gridTemplateColumns)
    expect(heading.style.minWidth).toBe(row.style.minWidth)
})

it('keeps primary detail actions visible without exposing secondary icons or duplicate file checkboxes', async () => {
    const css = document.createElement('style'); css.dataset.galleryCssTest = ''
    const source = resolve(process.cwd(), 'frontend/src/styles/action-display.css')
    css.textContent = readFileSync(existsSync(source) ? source : resolve(process.cwd(), 'src/styles/action-display.css'), 'utf8')
    document.head.append(css)
    await mount(h(GalleryCardActions, {
        compact: true, title: 'album', isFavorite: false, disabled: false, mutationDisabled: false,
        onToggleFavorite: vi.fn(), onTogglePin: vi.fn(), onOpenFolder: vi.fn(), onEdit: vi.fn(), onUnregister: vi.fn(),
        primaryActions: h(Fragment, null,
            h(ActionButton, { className: 'gallery-card-action', icon: h('svg'), label: 'play' }),
            h(ActionButton, { className: 'gallery-card-action', icon: h('svg'), label: 'expand' }),
            h('label', { 'data-duplicate-checkbox': true }, h('input', { type: 'checkbox' }))),
    }))
    const actions = document.querySelector('.gallery-detail-actions')!
    expect(actions.classList.contains('justify-end')).toBe(true)
    expect(getComputedStyle(actions.querySelector('[aria-label="album 즐겨찾기 추가"]')!).display).toBe('none')
    expect(getComputedStyle(actions.querySelector('[data-card-menu]')!).display).not.toBe('none')
    expect(getComputedStyle(actions.querySelector('[aria-label="play"]')!).display).not.toBe('none')
    expect(getComputedStyle(actions.querySelector('[aria-label="expand"]')!).display).not.toBe('none')
    expect(getComputedStyle(actions.querySelector('[data-duplicate-checkbox]')!).display).toBe('none')
})

it('shows one compact date and metadata summaries while preserving full values in labels and tooltips', async () => {
    const createdAt = new Date(2026, 11, 7, 0, 5).getTime()
    const fileCreatedAt = new Date(2025, 0, 2, 15, 30).getTime()
    const media = { id: 1, title: 'original title', fileCount: 1, createdAt, fileCreatedAt,
        platformNames: ['YouTube', 'Archive'], tagNames: ['Travel', 'Nature'], byteSize: 2048 } as any
    const onSort = vi.fn()
    await mount(h('div', null, h(GalleryDetailsHeading, { sort: 'registered', descending: true, onSort }),
        h('article', null, h(GalleryDetailCells, { media, previewPath: null, onClick: vi.fn(), children: h('div') }))))
    const row = document.querySelector('article')!
    expect(row.querySelectorAll('time')).toHaveLength(1)
    expect(row.querySelector('time')!.textContent).toBe('26.12.07 00:05')
    expect(row.querySelector('time')!.title).toContain(galleryDate(fileCreatedAt))
    expect(row.querySelector('[data-gallery-column=platform]')!.getAttribute('aria-label')).toBe('YouTube, Archive')
    expect(row.querySelector('[data-gallery-column=platform] img')).not.toBeNull()
    expect(row.querySelector('[data-gallery-column=platform]')!.textContent).toBe('+1')
    expect(row.querySelector('[data-gallery-column=tag]')!.textContent).toBe('태그 2')
    expect(row.querySelector('[data-gallery-column=tag]')!.getAttribute('title')).toBe('Travel, Nature')
    const title = row.querySelector('[data-card-select] span[title]')!
    expect(title.textContent).toBe('original title')
    expect(title.getAttribute('title')).toContain('Travel, Nature')
    expect(document.querySelector('[data-gallery-details-heading] [data-gallery-column=fileCreated]')).toBeNull()
})

it('keeps absent dates empty instead of treating them as the Unix epoch', () => {
    expect(galleryCompactDate(null)).toBe('—')
    expect(galleryCompactDate(undefined)).toBe('—')
})

it('uses bundled favicons and shows a square question mark for unknown platforms and failed images', async () => {
    await mount(h('div', null, h(PlatformFavicon, { name: ' YouTube ' }), h(PlatformFavicon, { name: 'custom platform' })))
    const icon = document.querySelector('img')!
    expect(icon.getAttribute('src')).toContain('youtube.png')
    expect(icon.getAttribute('src')).not.toMatch(/^https?:/)
    expect(document.querySelectorAll('[data-platform-fallback]')).toHaveLength(1)
    await act(async () => icon.dispatchEvent(new Event('error')))
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelectorAll('[data-platform-fallback]')).toHaveLength(2)
    expect(document.querySelector('[data-platform-fallback] rect')).not.toBeNull()
})
