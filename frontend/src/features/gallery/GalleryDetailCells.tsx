import type { ReactNode, MouseEvent } from 'react'
import type { GallerySort, MediaSummaryDto } from '@contracts/media-v2'
import { getLocale, translate } from '@renderer/shared/i18n'
import { MediaPreview } from '@renderer/shared/components/media/MediaPreview'
import { PlatformLink } from './PlatformLink'
import { GALLERY_DETAILS_COLUMNS, GALLERY_DETAILS_MIN_WIDTH } from './galleryLayout'

export const detailColumns = GALLERY_DETAILS_COLUMNS
export const galleryDate = (value?: number | null) => value == null ? '—' : new Date(value).toLocaleString(getLocale(), { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })
export function galleryCompactDate(value?: number | null) {
    if (value == null) return '—'
    const parts = new Intl.DateTimeFormat(getLocale(), { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(value)
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? ''
    return `${part('year')}.${part('month')}.${part('day')} ${part('hour')}:${part('minute')}`
}
function bytes(value?: number | null) {
    if (value == null) return '—'
    const unit = value < 1024 ? 'B' : value < 1024 ** 2 ? 'KiB' : value < 1024 ** 3 ? 'MiB' : 'GiB'
    const factor = unit === 'B' ? 1 : unit === 'KiB' ? 1024 : unit === 'MiB' ? 1024 ** 2 : 1024 ** 3
    return `${(value / factor).toFixed(unit === 'B' ? 0 : 1)} ${unit}`
}
export function GalleryDetailCells({ media, previewPath, resolveUrl, onClick, children, disabled }: {
    disabled?: boolean
    media: MediaSummaryDto; previewPath: string | null; resolveUrl?: (path: string | null | undefined) => string | null
    onClick(event: MouseEvent<HTMLButtonElement>): void; children: ReactNode
}) {
    const file = media.galleryFile, title = file?.title || file?.relativePath || file?.fileKey || media.title
    const type = file?.kind || (media.isUserAlbum || media.fileCount > 1 ? translate('gallery.album') : media.cover?.kind || '—')
    const registeredAt = file?.createdAt ?? media.createdAt
    const registered = galleryDate(registeredAt), fileCreated = galleryDate(media.fileCreatedAt)
    const platforms = media.platformNames ?? [], tags = media.tagNames ?? []
    const cell = 'min-w-0 truncate px-3 text-xs text-[var(--text-muted)]'
    return <>
        <button type="button" data-card-select data-card-focus disabled={disabled} aria-label={title} onClick={onClick} className="flex h-full min-w-0 items-center gap-3 pl-9 pr-3 text-left text-sm focus-visible:outline-2 focus-visible:outline-[var(--color-primary)]">
            <MediaPreview draggable={false} path={previewPath} resolveUrl={resolveUrl} title={title} className="size-10 shrink-0 rounded object-contain" />
            <span className="truncate" title={[title, `${translate('gallery.column.size')}: ${bytes(media.byteSize)}`, `${translate('gallery.order.registered')}: ${registered}`, `${translate('gallery.order.fileCreated')}: ${fileCreated}`, `${translate('gallery.order.platform')}: ${platforms.join(', ') || '—'}`, `${translate('gallery.order.tag')}: ${tags.join(', ') || '—'}`].join('\n')}>{title}</span>
        </button>
        <span data-gallery-column="kind" className={cell} title={type}>{type}</span>
        <span data-gallery-column="size" className={cell} title={bytes(media.byteSize)}>{bytes(media.byteSize)}</span>
        <time data-gallery-column="registered" className={cell} title={`${translate('gallery.order.registered')}: ${registered}\n${translate('gallery.order.fileCreated')}: ${fileCreated}`}>{galleryCompactDate(registeredAt)}</time>
        <PlatformLink names={platforms} url={media.requestUrl} disabled={disabled} className={cell} />
        <span data-gallery-column="tag" className={cell} aria-label={tags.join(', ') || '—'} title={tags.join(', ') || '—'}>{tags.length ? translate('gallery.tags', { count: tags.length }) : '—'}</span>
        {children}
    </>
}
export function GalleryDetailsHeading({ sort, descending, onSort }: { sort: GallerySort; descending: boolean; onSort(value: GallerySort): void }) {
    return <div data-gallery-details-heading data-action-boundary className="sticky -top-4 z-[1] grid h-9 items-center border-b border-[var(--border-line)] bg-[var(--bg-app)] text-xs font-medium md:-top-6" style={{ gridTemplateColumns: detailColumns, minWidth: GALLERY_DETAILS_MIN_WIDTH }}>
        {(['name','kind','size','registered','platform','tag'] as const).map(key => key === 'kind' || key === 'size'
            ? <span key={key} data-gallery-column={key} className="min-w-0 truncate px-3">{translate('gallery.column.' + key)}</span>
            : <button key={key} data-gallery-column={key} type="button" aria-label={translate('gallery.order.' + key)} className="h-full min-w-0 truncate px-3 text-left hover:bg-[var(--bg-hover)]" onClick={() => onSort(key)}>{translate('gallery.order.' + key)}{sort === key ? descending ? ' ↓' : ' ↑' : ''}</button>)}
        <span />
    </div>
}
