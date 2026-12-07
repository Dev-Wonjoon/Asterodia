// @vitest-environment happy-dom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '@renderer/app/providers/ConfirmProvider'
import { PlatformLink, platformLinkNames } from '@renderer/features/gallery/PlatformLink'
import { GalleryCard } from '@renderer/features/gallery/GalleryCard'
import { externalWebLink, openBrowserLink } from '@renderer/shared/utils/externalLink'
import { cleanupReact, clickButton, mount } from './reactHarness'

const mocks = vi.hoisted(() => ({ open: vi.fn(), toast: vi.fn() }))
vi.mock('@renderer/shared/api', () => ({ getApi: () => ({ openExternalUrl: mocks.open }) }))
vi.mock('@renderer/shared/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }))
afterEach(async () => { await cleanupReact(); vi.restoreAllMocks(); mocks.open.mockReset(); mocks.toast.mockReset() })
const url = 'https://youtu.be/Raw_ID?si=a%2fb+C&t=42#original'
const platform = (link: string | null = url) => h(PlatformLink, { names: ['YouTube'], url: link, className: '' })

it('shows the exact URL, cancels without opening and opens once only after Yes', async () => {
    const rowClick = vi.fn()
    await mount(h(ConfirmProvider, null, h('div', { onClick: rowClick }, platform())))
    await act(async () => document.querySelector<HTMLButtonElement>('[data-gallery-column=platform]')!.focus())
    await clickButton('YouTube')
    const dialog = document.querySelector('[role=alertdialog]')!
    expect(dialog.textContent).toContain('해당 링크로 이동하시겠습니까?')
    expect(dialog.querySelector('p')!.textContent).toBe(url)
    expect(mocks.open).not.toHaveBeenCalled()
    expect(rowClick).not.toHaveBeenCalled()
    await clickButton('아니요')
    expect(mocks.open).not.toHaveBeenCalled()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('YouTube')
    await clickButton('YouTube')
    await clickButton('예')
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(url)
    expect(document.querySelector('[role=alertdialog]')).toBeNull()
})

it('treats Escape as cancellation and does not invent a platform home link', async () => {
    await mount(h(ConfirmProvider, null, platform()))
    await clickButton('YouTube')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(mocks.open).not.toHaveBeenCalled()
    await cleanupReact()
    for (const link of [null, '', 'not a URL', 'javascript:alert(1)', 'file:///C:/private']) {
        const stop = await mount(h(ConfirmProvider, null, platform(link)))
        expect(document.querySelector<HTMLButtonElement>('[data-gallery-column=platform]')!.disabled).toBe(true)
        await stop()
    }
})

it('still opens an unknown-platform source link using its question mark icon', async () => {
    await mount(h(ConfirmProvider, null, h(PlatformLink, { names: ['Archive'], url, className: '' })))
    expect(document.querySelector('[data-platform-fallback]')).not.toBeNull()
    await clickButton('Archive'); await clickButton('예')
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(url)
})

it('reports browser launch failures', async () => {
    mocks.open.mockRejectedValue(new Error('browser unavailable'))
    await mount(h(ConfirmProvider, null, platform()))
    await clickButton('YouTube'); await clickButton('예')
    expect(mocks.toast).toHaveBeenCalledWith('링크를 열지 못했습니다. 다시 시도해 주세요.', 'error')
})

it('passes the unchanged link to a web tab without fetching or resolving its destination', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const fetch = vi.spyOn(globalThis, 'fetch')
    expect(externalWebLink(url)).toBe(url)
    await openBrowserLink(url)
    expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer')
    expect(fetch).not.toHaveBeenCalled()
    await expect(openBrowserLink('data:text/html,test')).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(1)
})

it('places the compact favicon before the card extension and preserves confirmation without selecting or playing the card', async () => {
    const onSelect = vi.fn(), onView = vi.fn(), onDetails = vi.fn()
    // Normal card requests omit details-only platform names; derive the icon from the stored source URL.
    const media = { id: 1, title: 'video', requestUrl: url, sourceKind: 'download', fileCount: 1, createdAt: 0, extension: 'MP4' } as any
    await mount(h(ConfirmProvider, null, h(GalleryCard, { media, previewPath: null, onSelect, onView, onDetails, children: null })))
    const metadata = document.querySelector('article p:last-child')!
    const button = metadata.querySelector<HTMLButtonElement>('[data-platform-link]')!
    expect(button).not.toBeNull()
    expect(button.hasAttribute('data-gallery-column')).toBe(false)
    expect(button.nextElementSibling!.textContent).toBe('MP4')
    expect(button.querySelector('img')!.getAttribute('src')).toContain('youtube.png')
    expect(metadata.lastElementChild!.textContent).toBe(new Date(0).toLocaleDateString('ko-KR'))
    await act(async () => button.click())
    expect(document.querySelector('[role=alertdialog] p')!.textContent).toBe(url)
    await clickButton('예')
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(url)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onView).not.toHaveBeenCalled()
    expect(onDetails).not.toHaveBeenCalled()
})

it('keeps explicit platform labels and uses only valid source hosts when labels are missing', () => {
    expect(platformLinkNames(['Archive'], url)).toEqual(['Archive'])
    expect(platformLinkNames(undefined, url)).toEqual(['youtu.be'])
    expect(platformLinkNames([], 'https://www.instagram.com/post?original=1')).toEqual(['instagram.com'])
    expect(platformLinkNames([], null)).toEqual([])
    expect(platformLinkNames(undefined, 'file:///private')).toEqual([])
})
