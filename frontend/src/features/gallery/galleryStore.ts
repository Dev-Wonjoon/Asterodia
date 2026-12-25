import { translateError, translate } from '@renderer/shared/i18n'
import type { MediaApi } from '@contracts/media-api'
import type { MoveSelection } from '@contracts/file-move-api'
import { readExpandedAlbums, saveExpandedAlbums } from '../../../../internal/webserver/web/album-state.js'
import type {
    MediaDetailDto,
    MediaEditRequest,
    MediaErrorCode,
    MediaPage,
    MediaResult,
    MediaSummaryDto,
    MediaUnregisterFilesRequest,
    MediaUnregisterRequest,
    MediaUnregisterResult,
    MediaFilter,
    GalleryView
} from '@contracts/media-v2'

export interface MediaViewError {
    code: MediaErrorCode | 'TRANSPORT_ERROR'
    message: string
}

type Status = 'idle' | 'loading' | 'ready' | 'error' | 'not_ready'

export interface GallerySnapshot {
    expandedMediaIds?: number[]
    list: {
        status: Status
        page: MediaPage<MediaSummaryDto>
        nextOffset: number
        refreshing: boolean
        loadingMore: boolean
        error: MediaViewError | null
        moreError: MediaViewError | null
    }
    detail: {
        mediaId: number | null
        status: Status
        data: MediaDetailDto | null
        offset: number
        error: MediaViewError | null
    }
    busy: boolean
    needsRefresh: boolean
    writeError: MediaViewError | null
    notice: string | null
}

export const MEDIA_PAGE_SIZE = 50
export const GALLERY_PAGE_SIZE = 24
const MAX_GALLERY_REFRESH_COUNT = 10000

export type GalleryBulkAction =
    | { kind: 'favorite'; value: boolean }
    | { kind: 'tags' | 'platforms'; names: string[]; remove: boolean }
    | { kind: 'unregister' }
    | { kind: 'openFolders'; open: (path: string) => Promise<void> }

export interface GalleryBulkResult {
    succeeded: number[]
    failed: { mediaId: number; message: string }[]
}

const transportError: MediaViewError = {
    code: 'TRANSPORT_ERROR',
    get message() { return translate("gallery.couldNotConfirmTheResponseRefreshToCheckThe") }
}

function emptyList(): GallerySnapshot['list'] {
    return {
        status: 'idle',
        page: {
            data: [],
            total: 0,
            hasNextPage: false
        },
        nextOffset: 0,
        refreshing: false,
        loadingMore: false,
        error: null,
        moreError: null
    }
}

function galleryRowKey(media: MediaSummaryDto): string {
    return media.galleryFile ? `album:${media.id}:file:${media.galleryFile.id}` : `album:${media.id}`
}

export function createGalleryStore(
    api: MediaApi,
    options: {
        favoritesOnly?: boolean
        expandAlbums?: boolean
        albumCards?: boolean
        galleryView?: GalleryView
        showAlbumFiles?: boolean
        sort?: import('@contracts/media-v2').GallerySort
        descending?: boolean
        details?: boolean
        reuseTotalOnAppend?: boolean
    } = {}
) {
    const favoritesOnly = options.favoritesOnly ?? false
    const expandAlbums = options.expandAlbums ?? false
    let filter: MediaFilter = {}
    let snapshot: GallerySnapshot = {
        // Explorer entry cards start grouped; old inline expansion preferences
        // remain available to legacy views without changing album membership.
        expandedMediaIds: expandAlbums && !options.albumCards ? readExpandedAlbums() : [],
        list: emptyList(),
        detail: {
            mediaId: null,
            status: 'idle',
            data: null,
            offset: 0,
            error: null
        },
        busy: false,
        needsRefresh: false,
        writeError: null,
        notice: null
    }

    const listeners = new Set<() => void>()
    let expandedAlbums = snapshot.expandedMediaIds ?? []
    let listToken = 0
    let detailToken = 0
    let refreshQueued = false
    let backgroundRefresh: Promise<boolean> | null = null
    let session = 0

    function publish(next: GallerySnapshot) {
        snapshot = next
        listeners.forEach((listener) => listener())
    }

    async function request<T>(
        action: () => Promise<MediaResult<T>>
    ): Promise<{ ok: true; data: T } | { ok: false; error: MediaViewError }> {
        try {
            return await action()
        } catch {
            return {
                ok: false,
                error: transportError
            }
        }
    }

    function cancelReads() {
        session++
        listToken++
        detailToken++

        publish({
            ...snapshot,
            list: {
                ...snapshot.list,
                status: snapshot.list.status === 'loading' ? 'idle' : snapshot.list.status,
                refreshing: false,
                loadingMore: false
            },
            detail:
                snapshot.detail.status === 'loading'
                    ? { ...snapshot.detail, status: 'idle' }
                    : snapshot.detail
        })
    }

    async function loadList(
        mode: 'refresh' | 'append' | 'background' = 'refresh',
        internal = false,
        refreshCountOverride?: number
    ): Promise<boolean> {
        const append = mode === 'append'
        const background = mode === 'background'
        const previous = snapshot.list

        if (background && (snapshot.busy || snapshot.needsRefresh || previous.status !== 'ready'
            || previous.refreshing || previous.loadingMore || previous.error || previous.moreError)) return false

        if (snapshot.busy && !internal) {
            if (!append) refreshQueued = true
            return false
        }

        if (
            append &&
            (snapshot.needsRefresh ||
                previous.status !== 'ready' ||
                previous.refreshing ||
                previous.loadingMore ||
                previous.error !== null ||
                !previous.page.hasNextPage)
        ) {
            return false
        }

        const token = ++listToken
        const requestedFilter = structuredClone(filter)
        const requestedExpanded = [...expandedAlbums]
        const pageSize = expandAlbums ? GALLERY_PAGE_SIZE : MEDIA_PAGE_SIZE

        // 변경 후 재조회할 때 이미 불러온 범위를 유지한다.
        const refreshCount = Math.max(pageSize, refreshCountOverride ?? previous.nextOffset)

        let offset = append ? previous.nextOffset : 0
        const knownTotal = append && expandAlbums && options.reuseTotalOnAppend && offset > 0 ? previous.page.total : undefined
        const byId = new Map<string, MediaSummaryDto>()
        if (append) {
            for (const row of previous.page.data) byId.set(galleryRowKey(row), row)
        }

        let total = previous.page.total
        let hasNextPage = false

        if (!background) publish({
            ...snapshot,
            list: {
                ...previous,
                status: previous.page.data.length > 0 ? 'ready' : 'loading',
                refreshing: !append,
                loadingMore: append,
                error: null,
                moreError: null
            }
        })

        function failList(error: MediaViewError): false {
            if (background) return false
            if (expandAlbums && !append) expandedAlbums = snapshot.expandedMediaIds ?? []
            publish({
                ...snapshot,
                list: {
                    ...snapshot.list,
                    status:
                        snapshot.list.page.data.length > 0
                            ? 'ready'
                            : error.code === 'NOT_READY'
                              ? 'not_ready'
                              : 'error',
                    refreshing: false,
                    loadingMore: false,
                    error: append ? null : error,
                    moreError: append ? error : null
                }
            })

            return false
        }

        do {
            // Reconcile the loaded range in bounded snapshots rather than
            // rebuilding it through hundreds of sequential 24-row requests.
            const refreshWindow = expandAlbums && !append
                ? Math.min(MAX_GALLERY_REFRESH_COUNT, Math.max(pageSize, refreshCount - offset)) : pageSize
            const result = await request(() =>
                api.list({
                    limit: pageSize,
                    ...(refreshWindow > pageSize ? { refreshCount: refreshWindow } : {}),
                    ...(knownTotal !== undefined ? { knownTotal } : {}),
                    offset,
                    favoritesOnly,
                    filter: requestedFilter,
                    ...(options.sort && (options.sort !== 'registered' || !options.descending) ? { sort: options.sort, descending: options.descending } : {}),
                    ...(options.details ? { details: true } : {}),
                    ...(expandAlbums ? { gallery: true, expandedMediaIds: requestedExpanded,
                        ...(options.albumCards ? { albumCards: true } : {}),
                        ...(options.galleryView !== undefined ? { galleryView: options.galleryView } : {}),
                        ...(options.showAlbumFiles !== undefined ? { showAlbumFiles: options.showAlbumFiles } : {}) } : {})
                })
            )

            // 검색 변경·새로고침·편집 이후 도착한 이전 응답은 무시한다.
            if (token !== listToken) return false

            if (!result.ok) {
                return failList(result.error)
            }

            const page = result.data
            if (expandAlbums && page.offset !== undefined && page.offset !== offset) {
                // A concurrent removal can rebase the second refresh chunk as
                // well as a normal appended page. Never join overlapping ranges.
                if (append || offset > 0) return loadList('refresh', internal, refreshCountOverride)
                return failList({ code: 'INVARIANT_VIOLATION', message: translate("gallery.couldNotLoadTheNextPagePleaseRefresh") })
            }

            if (page.hasNextPage && page.data.length === 0) {
                return failList({
                    code: 'INVARIANT_VIOLATION',
                    message: translate("gallery.couldNotLoadTheNextPagePleaseRefresh")
                })
            }

            const end = offset + page.data.length
            if (knownTotal !== undefined) {
                const countChanged = page.hasNextPage ? end >= knownTotal : end !== knownTotal
                if (countChanged || page.data.some(row => byId.has(galleryRowKey(row)))) {
                    // The old offset may no longer describe the same results. Recount
                    // and replace the range, including the page the user asked for.
                    return loadList('refresh', internal, offset + pageSize)
                }
            }

            for (const row of page.data) byId.set(galleryRowKey(row), row)
            offset = end

            total = knownTotal ?? page.total
            hasNextPage = page.hasNextPage
        } while (!append && hasNextPage && offset < refreshCount)

        if (expandAlbums) {
            expandedAlbums = requestedExpanded
            if (!options.albumCards) saveExpandedAlbums(requestedExpanded)
        }

        publish({
            ...snapshot,
            expandedMediaIds: expandAlbums ? requestedExpanded : snapshot.expandedMediaIds,
            list: {
                status: 'ready',
                page: {
                    data: [...byId.values()],
                    total,
                    hasNextPage
                },
                nextOffset: offset,
                refreshing: false,
                loadingMore: false,
                error: null,
                moreError: null
            }
        })

        return true
    }

    async function loadDetail(offset = snapshot.detail.offset, internal = false): Promise<boolean> {
        const mediaId = snapshot.detail.mediaId

        if (mediaId === null || (snapshot.busy && !internal)) {
            return false
        }

        const token = ++detailToken

        publish({
            ...snapshot,
            detail: {
                ...snapshot.detail,
                status: 'loading',
                offset,
                error: null
            }
        })

        const result = await request(() =>
            api.get({
                mediaId,
                fileLimit: MEDIA_PAGE_SIZE,
                fileOffset: offset
            })
        )

        if (token !== detailToken || snapshot.detail.mediaId !== mediaId) {
            return false
        }

        if (!result.ok) {
            publish({
                ...snapshot,
                detail: {
                    ...snapshot.detail,
                    status: result.error.code === 'NOT_READY' ? 'not_ready' : 'error',
                    error: result.error
                }
            })
            return false
        }

        if (offset > 0 && offset >= result.data.files.total) {
            const last = Math.max(
                0,
                Math.floor((result.data.files.total - 1) / MEDIA_PAGE_SIZE) * MEDIA_PAGE_SIZE
            )
            return loadDetail(last, internal)
        }

        publish({
            ...snapshot,
            detail: {
                mediaId,
                status: 'ready',
                data: result.data,
                offset,
                error: null
            }
        })

        return true
    }

    async function refresh(internal = false): Promise<boolean> {
        if (snapshot.busy && !internal) {
            refreshQueued = true
            return false
        }

        const results = await Promise.all([
            loadList('refresh', internal),
            snapshot.detail.mediaId === null
                ? Promise.resolve(true)
                : loadDetail(snapshot.detail.offset, internal)
        ])

        const complete = results.every(Boolean)

        if (complete) {
            publish({
                ...snapshot,
                needsRefresh: false,
                writeError: null
            })
        }

        return complete
    }

    async function mutate<T>(
        action: () => Promise<MediaResult<T>>,
        apply: (data: T) => void,
        successNotice: string | null = translate("gallery.changesApplied"),
        deferredRefresh = false
    ): Promise<boolean> {
        if (snapshot.busy || snapshot.needsRefresh) {
            return false
        }

        cancelReads()
        const operationSession = session

        publish({
            ...snapshot,
            busy: true,
            writeError: null,
            notice: null
        })

        try {
            const result = await request(action)

            if (operationSession !== session) {
                return result.ok
            }

            if (!result.ok) {
                publish({
                    ...snapshot,
                    writeError: result.error,
                    needsRefresh:
                        result.error.code === 'REVISION_CONFLICT' ||
                        result.error.code === 'TRANSPORT_ERROR'
                })
                return false
            }

            apply(result.data)

            // 성공한 변경과 후속 조회 실패를 구분한다.
            publish({
                ...snapshot,
                notice: successNotice,
                detail: {
                    ...snapshot.detail,
                    data: null
                }
            })

            if (deferredRefresh) {
                publish({ ...snapshot, busy: false })
                reconcile()
                return true
            }
            const loaded = await refresh(true)

            if (operationSession === session && !loaded) {
                publish({
                    ...snapshot,
                    needsRefresh: true,
                    notice: translate("gallery.changesWereAppliedButTheViewCouldNotReload")
                })
            }

            return true
        } finally {
            publish({
                ...snapshot,
                busy: false
            })

            if (refreshQueued) {
                refreshQueued = false
                void refresh()
            }
        }
    }

    function edited(media: MediaSummaryDto) {
        const page = snapshot.list.page

        const removeFromList = favoritesOnly && !media.isFavorite
        const data = page.data.flatMap(previous => {
            if (previous.id !== media.id) return [previous]
            if (removeFromList && !previous.galleryFile?.isFavorite) return []
            return [{ ...previous, ...media, ...(previous.galleryFile ? { isPinned: previous.isPinned } : {}) }]
        })
        const total = Math.max(0, page.total - (page.data.length - data.length))

        publish({
            ...snapshot,
            list: {
                ...snapshot.list,
                page: {
                    data,
                    total,
                    hasNextPage: data.length < total
                }
            }
        })
    }

    function removed(result: MediaUnregisterResult, requestedFiles: number[] = []) {
        const global = new Set(result.removedFileIds ?? [])
        const local = new Set(result.unlinkedFileIds ?? requestedFiles)
        const page = snapshot.list.page
        const data = page.data.filter(row => !(result.parentRemoved && row.id === result.mediaId)
            && !(row.galleryFile && (global.has(row.galleryFile.id) || (row.id === result.mediaId && local.has(row.galleryFile.id)))))
            .map(row => {
                if (row.id !== result.mediaId) return row
                const ids = global.size ? global : local
                return { ...row, revision: result.revision ?? row.revision,
                    fileCount: result.remainingFileCount ?? Math.max(0, row.fileCount - ids.size),
                    ...(row.managedFileCount !== undefined && result.removedManagedFileCount !== undefined ? { managedFileCount: Math.max(0, row.managedFileCount - result.removedManagedFileCount) } : {}),
                    cover: row.cover && ids.has(row.cover.fileId) ? null : row.cover }
            })
        const removedRows = page.data.length - data.length
        publish({ ...snapshot, list: { ...snapshot.list, nextOffset: Math.max(0, snapshot.list.nextOffset - removedRows),
            page: { ...page, data, total: Math.max(0, page.total - removedRows) } } })
        if (result.parentRemoved && snapshot.detail.mediaId === result.mediaId) {
            detailToken++
            publish({ ...snapshot, detail: { mediaId: null, status: 'idle', data: null, offset: 0, error: null } })
        }
    }

    // Confirmed writes are visible immediately. Reads can be superseded by a
    // newer page/filter request; a stale reconciliation must not lock that view.
    function reconcile() {
        const own = session, token = listToken + 1
        void loadList('background', true).then(loaded => {
            if (own === session && listToken === token) publish({ ...snapshot, needsRefresh: !loaded,
                ...(!loaded ? { notice: translate('gallery.changesWereAppliedButTheViewCouldNotReload') } : {}) })
        })
        if (snapshot.detail.mediaId !== null) void loadDetail(snapshot.detail.offset, true)
    }

    async function refreshMetadata(mediaIds: number[]): Promise<boolean> {
        if (!api.metadata) return loadList('background')
        const previous = snapshot.list, own = session, token = listToken
        if (snapshot.busy || snapshot.needsRefresh || previous.refreshing || previous.loadingMore) return false
        const rows = previous.page.data
        if (!rows.length) return true
        const ids = [...new Set(rows.map(row => row.id))]
        const files = [...new Set(rows.flatMap(row => row.galleryFile ? [row.galleryFile.id] : []))]
        for (let changedOffset = 0; changedOffset < mediaIds.length; changedOffset += 200) {
          for (let offset = 0; offset < Math.max(ids.length, files.length); offset += 200) {
            const result = await request(() => api.metadata!({ mediaIds: ids.slice(offset, offset + 200), fileIds: files.slice(offset, offset + 200), changedMediaIds: mediaIds.slice(changedOffset, changedOffset + 200) }))
            if (!result.ok || own !== session || token !== listToken || snapshot.busy) return false
            const metadata = new Map(result.data.media.map(row => [row.id, row]))
            const fileMetadata = new Map(result.data.files.map(file => [file.id, file]))
            publish({ ...snapshot, list: { ...snapshot.list, page: { ...snapshot.list.page,
                data: snapshot.list.page.data.map(row => { const next = metadata.get(row.id); const file = row.galleryFile && fileMetadata.get(row.galleryFile.id)
                    return next || file ? { ...row, ...next, ...(row.galleryFile ? { isPinned: row.isPinned, galleryFile: file ?? row.galleryFile } : {}) } : row }) } } })
          }
        }
        return true
    }

    async function editMetadata(input: MediaEditRequest): Promise<boolean> {
        if (snapshot.busy || snapshot.needsRefresh || !api.bulkEdit) return false
        const current = snapshot.detail.data?.id === input.mediaId ? snapshot.detail.data : snapshot.list.page.data.find(row => row.id === input.mediaId)
        if (!current || current.revision !== input.expectedRevision) return false
        const tags = snapshot.detail.data?.id === input.mediaId ? snapshot.detail.data.tags : []
        const removeTags = (input.tagChange?.removeIds ?? []).map(id => tags.find(tag => tag.id === id)?.name)
        if (removeTags.some(name => !name)) return false
        cancelReads()
        const own = session
        publish({ ...snapshot, busy: true, writeError: null, notice: null })
        try {
            const result = await request(() => api.bulkEdit!({ selection: [{ mediaId: input.mediaId, revision: input.expectedRevision }],
                addTags: input.tagChange?.addNames, removeTags: removeTags as string[],
                addPlatforms: input.platformChange?.addNames, removePlatforms: input.platformChange?.removeNames, isFavorite: input.isFavorite }))
            if (own !== session) return result.ok
            const update = result.ok ? result.data.updated.find(row => row.mediaId === input.mediaId) : undefined
            if (!result.ok || !update) {
                const error = result.ok ? result.data.failed[0]?.error : result.error
                publish({ ...snapshot, busy: false, writeError: error ?? null, needsRefresh: error?.code === 'REVISION_CONFLICT' || error?.code === 'TRANSPORT_ERROR' })
                return false
            }
            edited({ ...current, revision: update.revision, ...(input.isFavorite !== undefined ? { isFavorite: input.isFavorite } : {}) })
            const detail = snapshot.detail.data
            publish({ ...snapshot, busy: false, detail: detail?.id === input.mediaId && detail.revision === input.expectedRevision
                ? { ...snapshot.detail, data: { ...detail, revision: update.revision, ...(update.tags ? { tags: update.tags } : {}), ...(update.platforms ? { platforms: update.platforms } : {}), ...(input.isFavorite !== undefined ? { isFavorite: input.isFavorite } : {}) } }
                : snapshot.detail })
            if (filter.keyword || filter.tags?.length || filter.platforms?.length || options.details || options.sort === 'tag' || options.sort === 'platform' || (result.ok && result.data.visibilityChanged && !filter.showHidden)) void loadList('background', true)
            return true
        } finally { if (own === session && snapshot.busy) publish({ ...snapshot, busy: false }) }
    }

    async function bulk(selection: MoveSelection[], action: GalleryBulkAction, progress: (done: number, total: number) => void): Promise<GalleryBulkResult | null> {
        if (snapshot.busy || snapshot.needsRefresh || !selection.length) return null
        const grouped = new Map<number, MoveSelection>(), conflicts = new Set<number>()
        for (const item of selection) {
            const previous = grouped.get(item.mediaId)
            if (previous) {
                if (previous.revision !== item.revision) conflicts.add(item.mediaId)
                // A collection selection includes its files. File-only selections
                // stay file-only and share one revision-checked request per parent.
                if (previous.fileIds && item.fileIds) previous.fileIds = [...new Set([...previous.fileIds, ...item.fileIds])]
                else delete previous.fileIds
            } else grouped.set(item.mediaId, { ...item, ...(item.fileIds ? { fileIds: [...new Set(item.fileIds)] } : {}) })
        }
        const targets = [...grouped.values()]
        cancelReads()
        const own = session
        const operationFilter = filter
        const result: GalleryBulkResult = { succeeded: [], failed: [] }
        const folders = new Set<string>()
        let uncertain = false
        let metadataNeedsRefresh = Boolean(filter.keyword || filter.tags?.length || filter.platforms?.length || filter.authors?.length || options.details || options.sort === 'tag' || options.sort === 'platform')
        publish({ ...snapshot, busy: true, writeError: null, notice: null })
        try {
            if (api.bulkEdit && (action.kind === 'tags' || action.kind === 'platforms' || action.kind === 'favorite')) {
                const valid = targets.filter(target => !conflicts.has(target.mediaId))
                for (const target of targets.filter(target => conflicts.has(target.mediaId))) result.failed.push({ mediaId: target.mediaId, message: translate('gallery.thisPostChangedAfterSelectionRefreshAndSelectIt') })
                for (let offset = 0; offset < valid.length; offset += 200) {
                    const batch = valid.slice(offset, offset + 200)
                    if (own !== session || operationFilter !== filter || uncertain) {
                        result.failed.push(...batch.map(target => ({ mediaId: target.mediaId, message: translate('gallery.confirmThePreviousRequestResultBeforeRunningAgain') })))
                        continue
                    }
                    const response = await request(() => api.bulkEdit!({ selection: batch.map(({ mediaId, revision }) => ({ mediaId, revision })),
                        ...(action.kind === 'favorite' ? { isFavorite: action.value } : action.kind === 'platforms' ? action.remove ? { removePlatforms: action.names } : { addPlatforms: action.names } : action.remove ? { removeTags: action.names } : { addTags: action.names }) }))
                    if (response.ok) {
                        result.succeeded.push(...response.data.updated.map(row => row.mediaId))
                        result.failed.push(...response.data.failed.map(row => ({ mediaId: row.mediaId, message: translateError(row.error) })))
                        if (own === session) {
                            const updates = new Map(response.data.updated.map(row => [row.mediaId, row]))
                            const data = snapshot.list.page.data.flatMap(row => {
                                const update = updates.get(row.id)
                                if (!update) return [row]
                                if (favoritesOnly && action.kind === 'favorite' && !action.value && !row.galleryFile?.isFavorite) return []
                                return [{ ...row, revision: update.revision, ...(action.kind === 'favorite' ? { isFavorite: action.value } : {}) }]
                            })
                            const detail = snapshot.detail.data
                            const detailUpdate = detail && updates.get(detail.id)
                            publish({ ...snapshot, detail: detail && detailUpdate ? { ...snapshot.detail, data: { ...detail, revision: detailUpdate.revision,
                                ...(detailUpdate.tags ? { tags: detailUpdate.tags } : {}), ...(detailUpdate.platforms ? { platforms: detailUpdate.platforms } : {}),
                                ...(action.kind === 'favorite' ? { isFavorite: action.value } : {}) } } : snapshot.detail,
                                list: { ...snapshot.list, page: { ...snapshot.list.page, data,
                                total: Math.max(0, snapshot.list.page.total - (snapshot.list.page.data.length - data.length)) } } })
                        }
                        metadataNeedsRefresh ||= Boolean(response.data.visibilityChanged && !filter.showHidden)
                    } else {
                        result.failed.push(...batch.map(row => ({ mediaId: row.mediaId, message: translateError(response.error) })))
                        uncertain = response.error.code === 'TRANSPORT_ERROR'
                    }
                    if (own === session) progress(result.succeeded.length + result.failed.length, targets.length)
                }
                if (own === session) {
                    publish({ ...snapshot, busy: false, needsRefresh: uncertain })
                    if (!uncertain && result.succeeded.length && metadataNeedsRefresh) reconcile()
                }
                return result
            }
            for (const target of targets) {
                if (own !== session || operationFilter !== filter || uncertain) {
                    result.failed.push({ mediaId: target.mediaId, message: uncertain ? translate("gallery.confirmThePreviousRequestResultBeforeRunningAgain") : translate("gallery.theViewChangedSoTheActionWasNotRun") })
                    continue
                }
                const outcome = await request(async (): Promise<MediaResult<true>> => {
                    if (conflicts.has(target.mediaId)) return { ok: false, error: { code: 'REVISION_CONFLICT', message: translate("gallery.thisPostChangedAfterSelectionRefreshAndSelectIt"), context: {} } }
                    // Read the current revision without silently replacing the user's selection revision.
                    const current = await api.get({ mediaId: target.mediaId, fileLimit: 1, fileOffset: 0 })
                    if (!current.ok) return current
                    if (current.data.revision !== target.revision) return { ok: false, error: { code: 'REVISION_CONFLICT', message: translate("gallery.thisPostChangedAfterSelectionRefreshAndSelectIt"), context: {} } }
                    if (own !== session || operationFilter !== filter) throw new Error(translate("gallery.theViewHasChanged"))
                    if (action.kind === 'openFolders') {
                        const path = current.data.files.data[0]?.filepath
                        if (!path) return { ok: false, error: { code: 'NOT_FOUND', message: translate("gallery.noRegisteredFilePath"), context: {} } }
                        const normalized = path.replace(/\\/g, '/')
                        const folder = normalized.slice(0, normalized.lastIndexOf('/'))
                        const key = /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? folder.toLowerCase() : folder
                        if (!folders.has(key)) { await action.open(path); folders.add(key) }
                    } else if (action.kind === 'unregister') {
                        const response = await (target.fileIds
                            ? api.unregisterFiles({ mediaId: target.mediaId, expectedRevision: target.revision, fileIds: target.fileIds })
                            : api.unregisterMedia({ mediaId: target.mediaId, expectedRevision: target.revision }))
                        if (!response.ok) return response
                        if (own === session) removed(response.data, target.fileIds)
                    } else {
                        const response = await api.edit({ mediaId: target.mediaId, expectedRevision: target.revision,
                            ...(action.kind === 'favorite' ? { isFavorite: action.value } : action.kind === 'platforms' ? { platformChange: action.remove ? { removeNames: action.names } : { addNames: action.names } } : {
                                tagChange: action.remove
                                    ? { removeIds: current.data.tags.filter(tag => action.names.includes(tag.name)).map(tag => tag.id) }
                                    : { addNames: action.names }
                            }) })
                        if (!response.ok) return response
                        if (own === session) edited(response.data)
                    }
                    return { ok: true, data: true }
                })
                if (outcome.ok) result.succeeded.push(target.mediaId)
                else {
                    result.failed.push({ mediaId: target.mediaId, message: translateError(outcome.error) })
                    uncertain = outcome.error.code === 'TRANSPORT_ERROR'
                }
                if (own === session) progress(result.succeeded.length + result.failed.length, targets.length)
            }
            if (own === session && action.kind !== 'openFolders') {
                if (action.kind === 'unregister' && !uncertain) {
                    publish({ ...snapshot, busy: false }); reconcile()
                } else {
                    const loaded = await refresh(true)
                    if (own === session) publish({ ...snapshot, needsRefresh: !loaded || uncertain })
                }
            }
            return result
        } finally {
            if (own === session) publish({ ...snapshot, busy: false })
            else publish({ ...snapshot, busy: false, needsRefresh: true })
            if (refreshQueued) { refreshQueued = false; void refresh() }
        }
    }

    return {
        getSnapshot: () => snapshot,

        subscribe(listener: () => void) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },

        cancelReads,
        bulk,

        setFilter(next: MediaFilter = {}) {
            const copied = structuredClone(next)

            if (JSON.stringify(filter) === JSON.stringify(copied)) {
                return
            }

            filter = copied
            listToken++

            publish({
                ...snapshot,
                list: emptyList()
            })
        },

        refresh: (options?: { background?: boolean }) => {
            if (!options?.background) return refresh()
            if (backgroundRefresh) return backgroundRefresh
            const pending = loadList('background')
            backgroundRefresh = pending
            const clear = () => { if (backgroundRefresh === pending) backgroundRefresh = null }
            void pending.then(clear, clear)
            return pending
        },

        loadMore: () => loadList('append'),
        refreshMetadata,

        toggleAlbum(mediaId: number) {
            if (snapshot.busy || snapshot.needsRefresh || snapshot.list.refreshing) return Promise.resolve(false)
            const ids = expandedAlbums
            const next = ids.includes(mediaId) ? ids.filter(id => id !== mediaId) : [...ids, mediaId]
            const shown = snapshot.list.page.data.filter(item => item.id === mediaId && item.galleryFile).length
            const count = ids.includes(mediaId) ? snapshot.list.nextOffset - Math.max(0, shown - 1) : snapshot.list.nextOffset
            expandedAlbums = next
            return loadList('refresh', false, count)
        },

        loadDetail: (offset: number) => loadDetail(offset),

        async openDetail(mediaId: number, fileOffset = 0) {
            if (snapshot.busy) return false

            detailToken++

            publish({
                ...snapshot,
                writeError: null,
                detail: {
                    mediaId,
                    status: 'idle',
                    data: null,
                    offset: fileOffset,
                    error: null
                }
            })

            return loadDetail(fileOffset)
        },

        closeDetail() {
            if (snapshot.busy) return

            detailToken++

            publish({
                ...snapshot,
                detail: {
                    mediaId: null,
                    status: 'idle',
                    data: null,
                    offset: 0,
                    error: null
                }
            })
        },

        edit: (input: MediaEditRequest): Promise<boolean> => {
            if (input.favoriteFileId) return mutate(() => api.edit(input), () => {}, null)
            const metadataOnly = Object.keys(input).every(key => ['mediaId','expectedRevision','tagChange','platformChange','isFavorite'].includes(key)) && (input.tagChange || input.platformChange || input.isFavorite !== undefined)
            const base = snapshot.detail.data?.id === input.mediaId ? snapshot.detail.data : snapshot.list.page.data.find(row => row.id === input.mediaId)
            if (metadataOnly && api.bulkEdit && base && (!(input.tagChange?.removeIds?.length) || snapshot.detail.data?.id === input.mediaId)) return editMetadata(input)
            const favoriteOnly =
                input.isFavorite !== undefined &&
                Object.keys(input).every((key) =>
                    ['mediaId', 'expectedRevision', 'isFavorite'].includes(key)
                )
            return mutate(() => api.edit(input), media => {
                edited(media)
                if (input.isPinned !== undefined && input.pinFileId) {
                    publish({ ...snapshot, list: { ...snapshot.list, page: { ...snapshot.list.page,
                        data: snapshot.list.page.data.map(item => item.galleryFile?.id === input.pinFileId ? { ...item, isPinned: input.isPinned } : item)
                    } } })
                }
            }, favoriteOnly || input.isPinned !== undefined ? null : undefined)
        },

        unregisterFiles: (input: MediaUnregisterFilesRequest) =>
            mutate(() => api.unregisterFiles(input), result => removed(result, input.fileIds), undefined, true),

        unregisterMedia: (input: MediaUnregisterRequest) =>
            mutate(() => api.unregisterMedia(input), removed, undefined, true)
    }
}

export type GalleryStore = ReturnType<typeof createGalleryStore>
