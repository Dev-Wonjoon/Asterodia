import { getLocale, translate, useLanguage } from '@renderer/shared/i18n'
import { useCallback, useEffect, useLayoutEffect, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MediaSummaryDto } from '@contracts/media-v2'
import { MediaPreview } from '@renderer/shared/components/media/MediaPreview'
import { Music2, Pin } from 'lucide-react'
import { GalleryDetailCells, detailColumns } from './GalleryDetailCells'
import { GALLERY_DETAILS_MIN_WIDTH, GALLERY_DETAILS_ROW_HEIGHT } from './galleryLayout'
import { PlatformLink, platformLinkNames } from './PlatformLink'

export const galleryGridClass = 'gallery-grid grid items-start gap-4'

const THUMBNAIL_FADE_MS = 100

function FloatingThumbnail({ anchor, visible, onDismiss }: { anchor: HTMLButtonElement; visible: boolean; onDismiss: () => void }) {
    const [preview, setPreview] = useState<{ src: string; left: number; top: number; width: number; height: number } | null>(null)

    useLayoutEffect(() => {
        const place = () => {
            const image = anchor.querySelector('img')
            if (!image?.complete || !image.naturalWidth || !image.naturalHeight) { setPreview(null); return }
            const rect = image.getBoundingClientRect()
            const inset = 8, viewportWidth = window.innerWidth, viewportHeight = window.innerHeight
            if (!rect.width || !rect.height || viewportWidth <= inset * 2 || viewportHeight <= inset * 2) { setPreview(null); return }
            const { naturalWidth, naturalHeight } = image
            const fittedScale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight)
            const scale = Math.min(fittedScale * 2.5, (viewportWidth - inset * 2) / naturalWidth, (viewportHeight - inset * 2) / naturalHeight)
            const width = naturalWidth * scale, height = naturalHeight * scale
            const left = Math.max(inset, Math.min(rect.left + (rect.width - width) / 2, viewportWidth - width - inset))
            const top = Math.max(inset, Math.min(rect.top + (rect.height - height) / 2, viewportHeight - height - inset))
            setPreview({ src: image.currentSrc || image.src, left, top, width, height })
        }
        place()
        anchor.addEventListener('load', place, true)
        anchor.addEventListener('error', place, true)
        window.addEventListener('resize', place)
        window.addEventListener('scroll', onDismiss, true)
        window.addEventListener('blur', onDismiss)
        return () => {
            anchor.removeEventListener('load', place, true)
            anchor.removeEventListener('error', place, true)
            window.removeEventListener('resize', place)
            window.removeEventListener('scroll', onDismiss, true)
            window.removeEventListener('blur', onDismiss)
        }
    }, [anchor, onDismiss])

    useEffect(() => {
        if (visible) return
        if (!preview || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { onDismiss(); return }
        // The browser may skip transitionend if the pointer leaves before the first paint.
        const fallback = window.setTimeout(onDismiss, THUMBNAIL_FADE_MS + 50)
        return () => window.clearTimeout(fallback)
    }, [visible, preview, onDismiss])

    if (!preview) return null
    const { src, ...position } = preview
    return createPortal(<img data-gallery-floating-thumbnail aria-hidden="true" alt="" draggable={false} src={src}
        style={{ ...position, transitionDuration: `${THUMBNAIL_FADE_MS}ms` }}
        className={'pointer-events-none fixed z-40 object-contain transition-opacity ease-linear motion-reduce:transition-none ' + (visible ? 'opacity-100 starting:opacity-0' : 'opacity-0')}
        onTransitionEnd={event => { if (!visible && event.propertyName === 'opacity') onDismiss() }} />, document.body)
}

/** The desktop and HTTP clients render this same card. Actions depend on the client. */
export function GalleryCard({ media, previewPath, resolveUrl, selected, active, selection, disabled, viewDisabled, onView, onOpen, onDetails, onSelect, selectionKey, onAlbumDragStart, onAlbumDragEnd, onAlbumDragOver, onAlbumDragLeave, onAlbumDrop, albumDropActive, children, details = false }: {
    details?: boolean
    media: MediaSummaryDto
    previewPath: string | null
    resolveUrl?: (path: string | null | undefined) => string | null
    selected?: boolean
    active?: boolean
    selection?: ReactNode
    disabled?: boolean
    viewDisabled?: boolean
    onView(): void
    onOpen?: () => void
    onDetails(): void
    onSelect?: (event: MouseEvent) => void
    selectionKey?: string
    onAlbumDragStart?: (event: DragEvent<HTMLElement>) => void
    onAlbumDragEnd?: () => void
    onAlbumDragOver?: (event: DragEvent<HTMLElement>) => void
    onAlbumDragLeave?: (event: DragEvent<HTMLElement>) => void
    onAlbumDrop?: (event: DragEvent<HTMLElement>) => void
    albumDropActive?: boolean
    children: ReactNode
}) {
    useLanguage()
    const [hover, setHover] = useState<{ anchor: HTMLButtonElement; visible: boolean } | null>(null)
    const dismissThumbnail = useCallback(() => setHover(null), [])
    useLayoutEffect(dismissThumbnail, [details, dismissThumbnail])
    const title = media.galleryFile?.title || media.title
    const filename = (media.galleryFile?.relativePath || media.galleryFile?.filepath || '').split(/[\\/]/).pop() ?? ''
    const extensionIndex = filename.lastIndexOf('.')
    const extension = (media.galleryFile
        ? media.galleryFile.extension || (extensionIndex > 0 ? filename.slice(extensionIndex + 1) : media.galleryFile.detectedFormat)
        : media.extension)?.toUpperCase() || '—'
    const isAudio = media.galleryFile?.kind === 'audio' || (!media.galleryFile && (media.cover?.kind === 'audio' || extension === 'MP3'))
    const platforms = platformLinkNames(media.platformNames, media.requestUrl)
    const draggable = Boolean(onAlbumDragStart) && !viewDisabled && media.fileCount > 0
    function openCardMenu(card: HTMLElement): boolean {
        const trigger = card.querySelector<HTMLButtonElement>('[data-card-menu]')
        if (disabled || !trigger || trigger.disabled) return false
        dismissThumbnail()
        const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
        trigger.dispatchEvent(event)
        return event.defaultPrevented
    }
    return <article data-gallery-details={details || undefined} data-album-id={media.id} data-selection-key={selectionKey} data-selected={selected || undefined} data-detail-trigger
        draggable={onAlbumDragStart ? draggable : undefined} data-album-draggable={draggable || undefined}
        onPointerEnter={event => {
            if (event.pointerType === 'mouse' && !event.buttons && !viewDisabled) {
                const anchor = event.currentTarget.querySelector<HTMLButtonElement>('[data-card-focus]')
                if (anchor) setHover({ anchor, visible: true })
            }
        }}
        onPointerLeave={() => setHover(current => current?.visible ? { ...current, visible: false } : current)}
        onPointerDown={dismissThumbnail} onPointerCancel={dismissThumbnail}
        onClickCapture={event => {
            if (onSelect && !viewDisabled && event.detail === 1 && !(event.target as Element).closest('input,label,a,[data-action-boundary],button:not([data-card-select])')) {
                event.currentTarget.querySelector<HTMLButtonElement>('[data-card-focus]')?.focus({ preventScroll: true })
            }
        }}
        onContextMenu={event => {
            if (!event.defaultPrevented && !(event.target as Element).closest('[data-card-menu]') && openCardMenu(event.currentTarget)) {
                event.preventDefault()
                event.stopPropagation()
            }
        }}
        onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing) return
            if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                if (openCardMenu(event.currentTarget)) { event.preventDefault(); event.stopPropagation() }
            }
        }}
        onDragStart={event => {
            dismissThumbnail()
            if (draggable && !(event.target as Element).closest('input,label,a,[data-action-boundary],button:not([data-card-select])')) onAlbumDragStart?.(event)
            else if (onSelect || onAlbumDragStart) event.preventDefault()
        }}
        onDragEnd={onAlbumDragEnd}
        onDragOver={onAlbumDragOver}
        onDragLeave={onAlbumDragLeave}
        onDrop={onAlbumDrop}
        data-album-drop-id={onAlbumDrop ? media.id : undefined} data-drop-active={albumDropActive || undefined}
        onClick={event => { if (onSelect && event.detail < 2 && !viewDisabled && !(event.target as Element).closest('button,input,label,a,[data-action-boundary]')) onSelect(event) }}
        onDoubleClick={event => { if ((onSelect || onOpen) && !viewDisabled && (onOpen || media.fileCount > 0) && !event.ctrlKey && !event.metaKey && !event.shiftKey && !(event.target as Element).closest('input,label,[data-action-boundary],button:not([data-card-select])')) (onOpen ?? onView)() }}
        style={details ? { gridTemplateColumns: detailColumns, minWidth: GALLERY_DETAILS_MIN_WIDTH, height: GALLERY_DETAILS_ROW_HEIGHT } : undefined}
        className={(details ? 'relative grid items-center border-b bg-[var(--bg-sidebar)] text-left ' : 'motion-card relative min-w-0 rounded-xl border bg-[var(--bg-sidebar)] text-left ') + (onSelect ? 'select-none ' : '') + (albumDropActive || selected ? 'border-[var(--color-primary)] ring-2 ring-inset ring-[var(--color-primary)]' : active ? 'border-[var(--color-primary)]' : 'border-[var(--border-line)]')}>
        {albumDropActive && <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-[var(--bg-app)]/80 p-3">
            <span className="rounded-lg bg-[var(--color-primary)] px-3 py-2 text-sm font-semibold text-white">{translate("gallery.album.add")}</span>
        </div>}
        {selection}
        {details ? <GalleryDetailCells disabled={viewDisabled} media={media} previewPath={previewPath} resolveUrl={resolveUrl} onClick={event => {
            if (viewDisabled) return
            if (!onSelect || event.detail === 0 && !event.ctrlKey && !event.shiftKey && !event.metaKey) (onOpen ?? onView)()
            else if (event.detail < 2) onSelect(event)
        }}>{children}</GalleryDetailCells> : <>
        {media.isPinned && <span title={translate("gallery.pinned")} aria-label={translate("gallery.pinned")} className="pointer-events-none absolute left-2 top-2 z-10 flex size-7 items-center justify-center rounded bg-[var(--bg-sidebar)] text-[var(--color-primary)] shadow-sm"><Pin className="size-4" fill="currentColor" aria-hidden="true" /></span>}
        <button type="button" data-card-select data-card-focus disabled={viewDisabled || (!onSelect && !onOpen && media.fileCount === 0)} aria-label={onOpen ? translate('explorer.openAlbum', { name: title }) : title + (onSelect ? translate("gallery.selectDoubleClickToView") : translate("gallery.view"))} onClick={event => { if (!onSelect || event.detail === 0 && !event.ctrlKey && !event.shiftKey && !event.metaKey) (onOpen ?? onView)(); else if (event.detail < 2) onSelect(event) }}
            className="block w-full overflow-hidden rounded-t-xl text-left disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]">
            <MediaPreview draggable={false} path={previewPath} resolveUrl={resolveUrl} title={media.title} className="aspect-video w-full bg-[var(--bg-active)] object-contain"
                fallback={isAudio ? <div className="flex aspect-video w-full items-center justify-center bg-[var(--bg-active)] text-[var(--text-muted)]" aria-label={translate('media.audio')}><Music2 className="size-12" aria-hidden="true" /></div> : undefined} />
        </button>
        <div className="space-y-1 p-3">
            <h2 className="truncate font-medium"><button type="button" data-card-select aria-label={title + translate("gallery.suffix.details")} disabled={onSelect ? viewDisabled : disabled} onClick={event => { if (!onSelect || event.detail === 0 && !event.ctrlKey && !event.shiftKey && !event.metaKey) onDetails(); else if (event.detail < 2) onSelect(event) }}
                className="block w-full truncate text-left hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]">{media.galleryFile ? media.galleryFile.title || media.galleryFile.relativePath || translate("gallery.file", { fileId: (media.galleryFileOffset ?? 0) + 1 }) : media.title}</button></h2>
            <p className="flex min-w-0 items-center gap-1 text-xs text-[var(--text-muted)]"><span className={'inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[11px] ' + (media.isUserAlbum ? 'border-violet-400/40 text-violet-400' : 'border-[var(--border-line)]')}>
                {media.isUserAlbum ? translate("gallery.userAlbums") : media.sourceKind === 'local' ? translate("gallery.localFolder") : media.sourceKind === 'download' ? translate("gallery.downloadCollection") : media.sourceKind === 'edited' ? translate("gallery.editedOutput") : translate("gallery.existingMedia")}
            </span><span className="min-w-0 truncate" title={media.galleryFile ? `${media.title} · ${(media.galleryFileOffset ?? 0) + 1} / ${media.fileCount}` : undefined}>
                {media.galleryFile ? `${media.title} · ${(media.galleryFileOffset ?? 0) + 1} / ${media.fileCount}` : '· ' + translate("gallery.files.count", { count: media.fileCount })}
            </span></p>
            <p className="flex min-w-0 items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                <span className="flex min-w-0 items-center gap-1">
                    {platforms.length > 0 && <PlatformLink compact names={platforms} url={media.requestUrl} disabled={viewDisabled} className="text-[var(--text-muted)]" />}
                    <span className="truncate">{extension}</span>
                </span>
                <span className="shrink-0">{new Date(media.createdAt).toLocaleDateString(getLocale())}</span>
            </p>
        </div>
        {children}
        </>}
        {hover && previewPath && !viewDisabled && !albumDropActive && <FloatingThumbnail anchor={hover.anchor} visible={hover.visible} onDismiss={dismissThumbnail} />}
    </article>
}
