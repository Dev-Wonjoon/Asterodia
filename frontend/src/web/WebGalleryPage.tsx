import { canEditMedia, galleryEditCandidate } from '../features/mediaedit/canEditMedia'
import { BatchConvertPanel } from '../features/mediaedit/BatchConvertPanel'
import type { MoveSelection } from '@contracts/file-move-api'
import { translateError, translateMessage, translate, useLanguage } from '@renderer/shared/i18n'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronUp, Play, RefreshCw } from 'lucide-react'
import type { GallerySort, MediaFileDto, MediaFilter, MediaSummaryDto } from '@contracts/media-v2'
import { createGalleryStore } from '../features/gallery/galleryStore'
import { GalleryCard, galleryGridClass } from '../features/gallery/GalleryCard'
import { useGalleryExpansionMotion } from '../features/gallery/useGalleryExpansionMotion'
import { thumbnailPriorityTarget, useThumbnailPriority } from '../features/gallery/useThumbnailPriority'
import { useVirtualGallery } from '../features/gallery/useVirtualGallery'
import { galleryDisplayKey } from '../features/gallery/useGallerySelection'
import { GalleryCardActions } from '../features/gallery/GalleryCardActions'
import { GalleryActionMenu, GalleryLayoutMenu, GalleryOrderMenu } from '../features/gallery/GalleryToolbar'
import { GalleryDetailsHeading } from '../features/gallery/GalleryDetailCells'
import { useGalleryPreferences } from '../features/gallery/useGalleryPreferences'
import { MediaViewer } from '../features/gallery/MediaViewer'
import { MediaEditLauncher, type MediaEditControls } from '../features/mediaedit/MediaEditLauncher'
import { ListDetailLayout } from '../shared/components/layout/ListDetailLayout'
import { ActionButton } from '../shared/components/ui/ActionButton'
import { useInfiniteScroll } from '../shared/hooks/useInfiniteScroll'
import { getApi, refreshAccess } from './api'
import { toMediaUrl } from './media'
import { useContentVisibility } from '../shared/hooks/useContentVisibility'
import { WebContentFilters } from './WebContentFilters'
import { AlbumExplorer } from '../features/gallery/AlbumExplorer'
import { useSearchResultNavigation } from '../features/search/useSearchResultNavigation'

const button = 'rounded-lg border border-[var(--border-line)] px-3 py-2 text-sm disabled:opacity-40'
const noop = () => {}
export function WebGalleryPage({ title, filter, emptyMessage, onExplorerChange, searchResultNavigation = false }: {
    title: string; filter: MediaFilter; emptyMessage: string
    onExplorerChange?: (open: boolean) => void; searchResultNavigation?: boolean
}) {
    useLanguage()
    const visibility = useContentVisibility()
    const { layout, sort, descending, update } = useGalleryPreferences()
    const details = layout === 'details'
    const store = useMemo(
        () => createGalleryStore(getApi().media, { expandAlbums: true, albumCards: true, sort, descending, details, reuseTotalOnAppend: searchResultNavigation }),
        [visibility.key, visibility.showHidden, sort, descending, details, searchResultNavigation]
    )
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    const { list, detail } = state
    const root = useRef<HTMLDivElement>(null), sentinel = useRef<HTMLDivElement>(null)
    const [explorerId, setExplorerId] = useState<number | null>(null), [selectedKey, setSelectedKey] = useState<string | null>(null)
    const galleryPosition = useRef<{ scroll: number; focus: HTMLElement | null }>({ scroll: 0, focus: null })
    useEffect(() => { onExplorerChange?.(explorerId !== null) }, [explorerId, onExplorerChange])
    useEffect(() => () => onExplorerChange?.(false), [onExplorerChange])
    useLayoutEffect(() => {
        if (explorerId !== null) return
        if (root.current) root.current.scrollTop = galleryPosition.current.scroll
        if (galleryPosition.current.focus?.isConnected) galleryPosition.current.focus.focus({ preventScroll: true })
    }, [explorerId])
    const grid = useRef<HTMLDivElement>(null)
    const galleryKeys = useMemo(() => list.page.data.map(galleryDisplayKey), [list.page.data])
    const virtual = useVirtualGallery(grid, root, galleryKeys, undefined, layout)
    const editor = useRef<MediaEditControls>(null), serial = useRef(0)
    const [editEnabled, setEditEnabled] = useState(false), [editBusy, setEditBusy] = useState(false), [error, setError] = useState('')
    const [viewer, setViewer] = useState<{ mediaId: number; fileId?: number } | null>(null)
    const [readyThumbnails, setReadyThumbnails] = useState(new Set<number>())
    const [readyCovers, setReadyCovers] = useState(new Map<number, number>())
    useThumbnailPriority(grid, root, list.page.data, virtual.indices.join(','), explorerId === null && !viewer,
        (fileIds, covers) => {
            if (fileIds.length) setReadyThumbnails(previous => new Set([...previous, ...fileIds].slice(-256)))
            if (covers.length) setReadyCovers(previous => {
                const next = new Map(previous)
                for (const { mediaId, fileId } of covers) { next.delete(mediaId); next.set(mediaId, fileId) }
                return new Map([...next].slice(-256))
            })
        })
    const resolveGalleryImage = useCallback((path: string | null | undefined) => {
        const url = toMediaUrl(path)
        const thumbnail = url?.match(/^\/api\/files\/(\d+)\/thumbnail$/)
        return thumbnail && readyThumbnails.has(Number(thumbnail[1])) ? url + '?ready=1' : url
    }, [readyThumbnails])
    const [conversionSelection, setConversionSelection] = useState<Record<string, MoveSelection>>({})
    const [conversion, setConversion] = useState<MoveSelection[] | null>(null)
    const closeViewer = useCallback(() => setViewer(null), [])
    const [anchor, setAnchor] = useState<{ id: number; top: number } | null>(null)
    const filterKey = JSON.stringify({ ...filter, ...(visibility.showHidden ? { showHidden: true } : {}) })
    useEffect(() => setConversionSelection({}), [filterKey, visibility.key])
    useLayoutEffect(() => setViewer(null), [visibility.key, visibility.showHidden])
    useEffect(() => {
        store.setFilter(JSON.parse(filterKey)); void store.refresh()
        root.current?.scrollTo({ top: 0 }); ++serial.current; setError(''); setEditBusy(false)
        return () => { ++serial.current; store.cancelReads() }
    }, [store, filterKey])
    useEffect(() => {
        let alive = true
        const check = async () => { try { const access = await refreshAccess(); if (alive) setEditEnabled(access.enabled) } catch { if (alive) setEditEnabled(false) } }
        void check(); const timer = setInterval(check, 5000)
        return () => { alive = false; clearInterval(timer) }
    }, [])
    useInfiniteScroll({
        rootRef: root,
        targetRef: sentinel,
        enabled: explorerId === null && list.status === 'ready' && list.page.hasNextPage && !list.refreshing && !list.loadingMore && !list.moreError && !list.error && !detail.mediaId && !viewer,
        preservePosition: { listKey: filterKey, items: list.page.data },
        onLoadMore: store.loadMore
    })
    useLayoutEffect(() => {
        if (!anchor || list.refreshing) return
        const card = root.current?.querySelector(`[data-album-id="${anchor.id}"]`)
        if (card && root.current) root.current.scrollTop += card.getBoundingClientRect().top - anchor.top
        setAnchor(null)
    }, [anchor, list.refreshing, list.page.data])
    const beginExpansionMotion = useGalleryExpansionMotion(grid, root, list.page.data, list.refreshing, filterKey)
    async function openEditor(media?: MediaSummaryDto, target?: MediaFileDto) {
        if (!editEnabled || editBusy) return
        if (media && !target && !canEditMedia(galleryEditCandidate(media))) return
        const own = ++serial.current
        setError(''); setEditBusy(true)
        try {
            let file = target ?? media?.galleryFile
            if (media && !file) {
                const result = await getApi().media.get({ mediaId: media.id, fileOffset: 0, fileLimit: 1 })
                if (!result.ok) throw new Error(translateError(result.error))
                if (own !== serial.current) return
                file = result.data.files.data[0]
                if (result.data.revision !== media.revision || result.data.fileCount !== 1 || !file || file.id !== media.cover?.fileId || !canEditMedia(file)) throw new Error(translate("common.theMediaHasChangedRefreshAndReopenIt"))
            }
            if (own === serial.current && (!file || canEditMedia(file))) editor.current?.open(file)
        } catch (failure) { if (own === serial.current) setError(failure instanceof Error ? failure.message : translate('gallery.couldNotLoadFileForEditing')) }
        finally { if (own === serial.current) setEditBusy(false) }
    }
    const busy = list.refreshing || list.status === 'loading'
    const resultNavigation = useSearchResultNavigation({
        enabled: searchResultNavigation, store, filterKey, detailMediaId: detail.mediaId,
        blocked: busy || state.busy || list.loadingMore || detail.status === 'loading' || viewer !== null || explorerId !== null,
        select(mediaId, fileOffset) {
            if (store.getSnapshot().busy) return false
            void store.openDetail(mediaId, fileOffset)
            return true
        },
    })
    function selectSort(value: GallerySort) {
        if (value !== sort) update({ sort: value, descending: value === 'registered' || value === 'fileCreated' })
    }
    const openViewer = (media: MediaSummaryDto, fileId = media.galleryFile?.id) => setViewer({ mediaId: media.id, fileId })
    function toggle(media: MediaSummaryDto, trigger: HTMLElement) {
        const card = trigger.closest('article')
        if (card) setAnchor({ id: media.id, top: card.getBoundingClientRect().top })
        const cancelMotion = beginExpansionMotion(media.id)
        void Promise.resolve(store.toggleAlbum(media.id)).then(changed => { if (changed === false) cancelMotion() }, cancelMotion)
    }
    return <>
        {conversion && <BatchConvertPanel selection={conversion} allowReveal={false} onClose={() => setConversion(null)} onChanged={() => { void store.refresh() }} />}
        {explorerId !== null && <AlbumExplorer allowReveal={false} allowConversion={editEnabled} mediaId={explorerId} initialFilter={filter} onClose={() => setExplorerId(null)} onChanged={() => { void store.refresh() }} />}
        <div hidden={explorerId !== null} inert={explorerId !== null} className="h-full">
        <MediaEditLauncher compact controlRef={editor} allowReveal={false} disabled={!editEnabled} />
        {viewer && <MediaViewer {...viewer} onClose={closeViewer} />}
        <ListDetailLayout listRef={root} detailKey={resultNavigation.key ?? detail.mediaId} detailLabel={translate("gallery.mediaDetails")}
            detailNavigation={resultNavigation.controls} onClose={store.closeDetail}
            detail={detail.mediaId ? <div className="space-y-4">
                {detail.error && <p role="alert">{translateError(detail.error)}</p>}
                {detail.status === 'loading' && <p role="status">{translate("common.loadingMedia")}</p>}
                {detail.data && <>
                    <h3 className="break-words font-semibold">{detail.data.title}</h3>
                    {detail.data.files.data.map(file => <section key={file.id} className="space-y-2 rounded-xl border border-[var(--border-line)] p-3">
                        <p className="break-words text-sm">{file.title || translate("gallery.file", { fileId: file.id })}</p>
                        <button type="button" className={button} onClick={() => openViewer(detail.data!, file.id)}>{translate("viewer.open")}</button>
                        {editEnabled && canEditMedia(file) && <button type="button" className={button} disabled={editBusy} onClick={() => void openEditor(undefined, file)}>{translate(file.kind === 'image' ? 'editor.editAnimation' : 'gallery.editor.createAnimation')}</button>}
                    </section>)}
                    <nav aria-label={translate("common.filePage")} className="flex gap-2"><button type="button" className={button} disabled={detail.offset === 0 || detail.status === 'loading'} onClick={() => void store.loadDetail(Math.max(0, detail.offset - 24))}>{translate("gallery.previousFiles")}</button><button type="button" className={button} disabled={!detail.data.files.hasNextPage || detail.status === 'loading'} onClick={() => void store.loadDetail(detail.offset + 24)}>{translate("gallery.nextFiles")}</button></nav>
                </>}
            </div> : undefined}>
            <div className="gallery-details-container min-w-0 space-y-5 pb-6">
                <header className="flex flex-wrap items-center justify-between gap-3">
                    <h1 className="text-lg font-semibold">{title}</h1>
                    <div className="flex items-center gap-2">
                        {editEnabled && <button type="button" className={button} disabled={busy} onClick={() => setConversion(Object.values(conversionSelection))}>{translate('conversion.title')} ({Object.keys(conversionSelection).length})</button>}
                        <ActionButton icon={<RefreshCw />} label={translate("common.refresh")} disabled={busy} onClick={() => void store.refresh()} />
                        {editEnabled && <GalleryActionMenu label={translate("gallery.menu")}><button type="button" role="menuitem" disabled={editBusy} onClick={() => void openEditor()} className="w-full rounded px-3 py-2 text-left text-sm hover:bg-[var(--bg-hover)]">{translate("gallery.editor.createAnimation")}</button></GalleryActionMenu>}
                    </div>
                </header>
                <div className="relative z-[2] flex w-full max-w-64 justify-between gap-2 [&_button]:min-h-11">
                    <GalleryLayoutMenu layout={layout} onLayout={value => update({ layout: value })} />
                    <GalleryOrderMenu sort={sort} descending={descending} onSort={selectSort} onDescending={value => update({ descending: value })} />
                </div>
                <WebContentFilters visibility={visibility} disabled={busy || viewer !== null} />
                {(list.status === 'loading' || editBusy) && <p role="status" className="text-sm text-[var(--text-muted)]">{translate(editBusy ? 'gallery.loadingFileForEditing' : 'common.loadingCollections')}</p>}
                {(error || list.error) && <p role="alert">{translateMessage(error) || translateError(list.error)}</p>}
                {list.status === 'ready' && !list.page.total && <p className="py-16 text-center text-[var(--text-muted)]">{emptyMessage}</p>}
                <div className="relative isolate">
                {details && list.page.data.length > 0 && <GalleryDetailsHeading sort={sort} descending={descending} onSort={value => value === sort ? update({ descending: !descending }) : selectSort(value)} />}
                <div ref={grid} className={galleryGridClass + ' motion-gallery-grid'} style={virtual.style} aria-label={translate("common.mediaList")} aria-busy={busy}>
                    {virtual.indices.map(index => {
                        const media = list.page.data[index]
                        const readyCover = readyCovers.get(media.id)
                        const editCandidate = galleryEditCandidate(media)
                        return <div key={galleryDisplayKey(media)} data-gallery-key={galleryDisplayKey(media)} {...thumbnailPriorityTarget(media)} style={virtual.slotStyle(index)}><GalleryCard
                        media={media} details={details} active={detail.mediaId === media.id} disabled={busy} viewDisabled={busy}
                        selectionKey={media.galleryFile ? `file:${media.galleryFile.id}` : `media:${media.id}`}
                        selected={selectedKey === (media.galleryFile ? `file:${media.galleryFile.id}` : `media:${media.id}`)}
                        onSelect={() => setSelectedKey(media.galleryFile ? `file:${media.galleryFile.id}` : `media:${media.id}`)}
                        previewPath={media.galleryFile?.thumbnailPath ?? media.cover?.path ?? (readyCover ? '/api/files/' + readyCover + '/thumbnail' : null)} resolveUrl={resolveGalleryImage}
                        selection={editEnabled && <label className={'absolute z-10 rounded bg-[var(--bg-sidebar)] p-2 ' + (details ? 'left-1 top-1/2 -translate-y-1/2' : 'right-2 top-2')} onClick={event => event.stopPropagation()}><input type="checkbox" aria-label={translate('conversion.selectItem', { title: media.title })} checked={Boolean(conversionSelection[galleryDisplayKey(media)])} disabled={busy} onChange={event => {
                            const checked = event.target.checked
                            setConversionSelection(previous => { const next = { ...previous }; const key = galleryDisplayKey(media); if (checked) next[key] = { mediaId: media.id, revision: media.revision, ...(media.galleryFile ? { fileIds: [media.galleryFile.id] } : {}) }; else delete next[key]; return next })
                        }} /></label>}
                        onView={() => openViewer(media)} onOpen={!media.galleryFile ? () => {
                            galleryPosition.current = { scroll: root.current?.scrollTop ?? 0, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null }
                            store.closeDetail(); setExplorerId(media.id)
                        } : undefined} onDetails={() => resultNavigation.open(media)}>
                        <GalleryCardActions
                            compact={details}
                            primaryActions={<>
                                <ActionButton className="gallery-card-action" icon={<Play />} label={translate("viewer.open")} disabled={busy || !media.fileCount} onClick={() => openViewer(media)} />
                                {(media.fileCount > 1 || media.galleryFile) && <ActionButton className="gallery-card-action" icon={media.galleryFile ? <ChevronUp /> : <ChevronDown />} label={`${media.isUserAlbum ? translate("gallery.album") : translate("media.file")} ${media.galleryFile ? translate("gallery.collapse") : translate("gallery.expand")}`} aria-label={`${media.title} ${media.isUserAlbum ? translate("gallery.album") : translate("media.file")} ${media.galleryFile ? translate("gallery.collapse") : translate("gallery.expand")}`} aria-expanded={!!media.galleryFile} disabled={busy} onClick={event => toggle(media, event.currentTarget)} />}
                            </>}
                            title={media.galleryFile?.title || media.title} isFavorite={media.isFavorite} disabled={busy} mutationDisabled={busy} readOnly
                            onToggleFavorite={noop} onOpenFolder={noop} onEdit={noop} onUnregister={noop}
                            onView={media.fileCount ? () => openViewer(media) : undefined} onDetails={() => resultNavigation.open(media)}
                            onToggleFiles={media.fileCount > 1 || media.galleryFile ? event => toggle(media, event.currentTarget) : undefined}
                            filesLabel={`${media.isUserAlbum ? translate("gallery.album") : translate("media.file")} ${media.galleryFile ? translate("gallery.collapse") : translate("gallery.expand")}`} filesExpanded={!!media.galleryFile}
                            editorDisabled={editBusy} onCreateAnimation={editEnabled && canEditMedia(editCandidate) ? () => void openEditor(media) : undefined}
                            animationEditorLabel={editCandidate?.kind === 'image' ? translate('editor.editAnimation') : undefined} />
                    </GalleryCard></div>})}
                </div>
                </div>
                <div ref={sentinel} className="h-px" aria-hidden="true" />
                {list.loadingMore && <p role="status" className="text-center text-sm">{translate("gallery.loading")}</p>}
                {list.moreError && <p role="alert">{translateError(list.moreError)}</p>}
                {list.page.hasNextPage && <div className="text-center"><button type="button" className={button} disabled={busy || list.loadingMore} onClick={() => void store.loadMore()}>{list.moreError ? translate("common.retry") : translate("gallery.loadMore")}</button></div>}
            </div>
        </ListDetailLayout>
        </div>
    </>
}
