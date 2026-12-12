import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import type { DuplicateFile, DuplicateGroup, DuplicateScan, RemoveDuplicatesRequest } from '@contracts/media-v2'
import { getApi } from '@renderer/shared/api'
import { useConfirm } from '@renderer/shared/hooks/useConfirm'
import { translate, translateError, useLanguage } from '@renderer/shared/i18n'
import { MediaPreview } from '@renderer/shared/components/media/MediaPreview'
import { formatBytes } from '@renderer/shared/utils/formatBytes'
import { removalConfirmation } from './galleryRemoval'

const pageSize = 20
const removalLimit = 200
const button = 'inline-flex items-center gap-2 rounded-lg border border-[var(--border-line)] px-3 py-2 text-sm disabled:opacity-40'

export function DuplicateMediaView({ showHidden, busy, onBusyChange, onClose, onChanged }: {
    showHidden: boolean
    busy: boolean
    onBusyChange: (busy: boolean) => void
    onClose: () => void
    onChanged: () => void
}) {
    useLanguage()
    const { confirm } = useConfirm()
    const [scan, setScan] = useState<DuplicateScan | null>(null)
    const [scanVersion, setScanVersion] = useState(0)
    const [visibleGroups, setVisibleGroups] = useState(pageSize)
    const [scanning, setScanning] = useState(true)
    const [error, setError] = useState('')
    const [removed, setRemoved] = useState(0)
    const heading = useRef<HTMLHeadingElement>(null)
    const operation = useRef(false)

    useEffect(() => { heading.current?.focus() }, [])
    useEffect(() => {
        const controller = new AbortController()
        const find = getApi().media.findDuplicates
        setScan(null); setScanning(true); setError(''); setVisibleGroups(pageSize)
        void (async () => {
            try {
                if (!find) throw new Error(translate('duplicates.unavailable'))
                const result = await find(showHidden, controller.signal)
                if (!result.ok) throw new Error(translateError(result.error))
                if (!controller.signal.aborted) setScan(result.data)
            } catch (failure) {
                if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure))
            } finally {
                if (!controller.signal.aborted) setScanning(false)
            }
        })()
        return () => controller.abort()
    }, [scanVersion, showHidden])

    async function remove(hash: string, keep: DuplicateFile, files: DuplicateFile[]) {
        const removeCopies = getApi().media.removeDuplicates
        if (!removeCopies || operation.current) return
        operation.current = true
        onBusyChange(true)
        setError(''); setRemoved(0)
        try {
            const deleteFiles = files.filter(file => file.storageKind === 'app_managed').length
            const options = removalConfirmation({ deleteFiles, unregisterFiles: files.length - deleteFiles, albumFiles: 0, albums: 0, emptyCollections: 0 }, files.length)
            if (!await confirm({ ...options, message: options.message + '\n\n' + translate('duplicates.albumRemoval') })) return
            const target = ({ fileId, revision, storageKind }: DuplicateFile) => ({ fileId, revision, storageKind })
            const request: RemoveDuplicatesRequest = { hash, keep: target(keep), remove: files.map(target) }
            const result = await removeCopies(request)
            if (!result.ok) throw new Error(translateError(result.error))
            setRemoved(result.data.removed)
            setScanVersion(value => value + 1)
            onChanged()
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
            operation.current = false
            onBusyChange(false)
        }
    }

    return <section className="flex h-full min-h-0 flex-col" aria-labelledby="duplicate-media-heading">
        <header className="flex flex-wrap items-center gap-3 border-b border-[var(--border-line)] px-4 py-3">
            <button type="button" className={button} disabled={busy} onClick={onClose}><ArrowLeft size={16} aria-hidden="true" />{translate('navigation.gallery')}</button>
            <h1 ref={heading} tabIndex={-1} id="duplicate-media-heading" className="flex-1 text-lg font-semibold">{translate('duplicates.find')}</h1>
            <button type="button" className={button} disabled={busy || scanning} onClick={() => { setRemoved(0); setScanVersion(value => value + 1) }}><RefreshCw size={16} aria-hidden="true" />{translate('duplicates.rescan')}</button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            {removed > 0 && <p role="status" className="text-sm">{translate('duplicates.removed', { count: removed })}</p>}
            {scanning && <p role="status" className="text-sm">{translate('duplicates.scanning')}</p>}
            {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
            {scan && scan.skipped > 0 && <p className="text-sm text-[var(--text-muted)]">{translate('duplicates.skipped', { count: scan.skipped })}</p>}
            {scan && (scan.groups.length > 0 ? <p className="text-sm text-[var(--text-muted)]">{translate('duplicates.instructions')}</p> : <p className="text-sm">{translate('duplicates.empty')}</p>)}
            {scan?.groups.slice(0, visibleGroups).map(group => <CopyGroup key={group.hash} group={group} busy={busy} onRemove={(keep, files) => void remove(group.hash, keep, files)} />)}
            {scan && scan.groups.length > visibleGroups && <button type="button" className={button} disabled={busy} onClick={() => setVisibleGroups(value => value + pageSize)}>{translate('gallery.loadMore')}</button>}
        </div>
    </section>
}

function CopyGroup({ group, busy, onRemove }: { group: DuplicateGroup; busy: boolean; onRemove: (keep: DuplicateFile, files: DuplicateFile[]) => void }) {
    const [keepId, setKeepId] = useState<number | null>(null)
    const [selected, setSelected] = useState<number[]>([])
    const retained = group.files.find(file => file.fileId === keepId)

    return <fieldset className="space-y-3 rounded-xl border border-[var(--border-line)] p-3" disabled={busy}>
        <legend className="px-1 text-sm font-semibold">{translate('duplicates.group', { count: group.files.length, size: formatBytes(group.size) })}</legend>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-3">
            {group.files.map(file => <article key={file.fileId} className="min-w-0 space-y-2 rounded-lg border border-[var(--border-line)] bg-[var(--bg-sidebar)] p-3">
                <MediaPreview title={file.title} path={file.previewPath || null} className="aspect-video w-full rounded bg-[var(--bg-active)] object-contain" />
                <h2 className="break-words text-sm font-semibold">{file.title}</h2>
                <p className="break-all text-xs text-[var(--text-muted)]">{file.path}</p>
                {file.albums.length > 0 && <p className="break-words text-xs text-[var(--text-muted)]">{translate('duplicates.albums', { names: file.albums.join(', ') })}</p>}
                <label className="flex items-center gap-2 text-sm"><input type="radio" name={'duplicate-keeper-' + group.hash} checked={keepId === file.fileId} onChange={() => {
                    setKeepId(file.fileId)
                    setSelected(values => values.filter(value => value !== file.fileId))
                }} />{translate('duplicates.keep')}</label>
                {file.shared ? <p className="text-xs text-[var(--text-muted)]">{translate('duplicates.shared')}</p> : <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected.includes(file.fileId)}
                    disabled={!retained || retained.fileId === file.fileId || (selected.length >= removalLimit && !selected.includes(file.fileId))}
                    onChange={event => {
                        const checked = event.target.checked
                        setSelected(values => checked ? [...values, file.fileId] : values.filter(value => value !== file.fileId))
                    }} />{translate(file.storageKind === 'app_managed' ? 'gallery.deleteFiles' : 'gallery.unregisterFile')}</label>}
            </article>)}
        </div>
        <button type="button" className={button} disabled={!retained || !selected.length} onClick={() => {
            if (retained) onRemove(retained, group.files.filter(file => selected.includes(file.fileId)))
        }}>{translate('duplicates.removeSelected', { count: selected.length })}</button>
    </fieldset>
}
