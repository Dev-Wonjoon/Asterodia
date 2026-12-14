import { translateError, translate, useLanguage } from '@renderer/shared/i18n'
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { getApi } from '@renderer/shared/api'
import { toMediaUrl } from '@renderer/shared/utils/media'
import { mountMediaEditor } from '../../../../internal/webserver/web/editor.js'
import '../../../../internal/webserver/web/editor.css'
import { animationFormat } from './canEditMedia'

export interface MediaEditFile { id: number; filepath: string; title: string | null; fileKey: string; duration: number | null; kind?: string; detectedFormat?: string | null; extension?: string | null }
export interface MediaEditControls { open(file?: MediaEditFile): void }
type EditorSource = { id: number; title: string; kind?: string; detectedFormat?: string | null; duration?: number | null; src?: string | null }

export function MediaEditLauncher({ file, disabled = false, compact = false, controlRef, allowReveal = true }: { file?: MediaEditFile; disabled?: boolean; compact?: boolean; controlRef?: Ref<MediaEditControls>; allowReveal?: boolean }) {
    useLanguage()
    const [request, setRequest] = useState<{ file?: EditorSource } | null>(null)
    const openEditor = (value = file) => {
        if (disabled) return
        setRequest({ file: value ? {
            id: value.id, title: value.title || value.fileKey, kind: value.kind,
            detectedFormat: animationFormat(value) ?? value.detectedFormat,
            duration: value.duration, src: toMediaUrl(value.filepath),
        } : undefined })
    }
    useImperativeHandle(controlRef, () => ({ open: openEditor }))
    const host = useRef<HTMLDivElement>(null)
    useEffect(() => {
        if (!request || !host.current) return
        const api = getApi()
        const editor = mountMediaEditor(host.current, {
            api: api.mediaEdit,
            chooseOutputDirectory: allowReveal ? () => api.chooseEditOutputDirectory() : undefined,
            file: request.file,
            onClose: () => setRequest(current => current === request ? null : current),
            onEditResult: (file: EditorSource) => setRequest(current => current === request ? { file } : current),
            reveal: allowReveal ? async (id: string) => {
                const result = await api.mediaEdit.resultPath({ id })
                if (!result.ok) throw new Error(translateError(result.error))
                await api.showItemInFolder(result.data)
            } : undefined,
        })
        return () => editor.destroy()
    }, [request, allowReveal])
    return <>{!compact && <button type="button" disabled={disabled} onClick={() => openEditor()} className="rounded-lg border border-[var(--border-line)] px-3 py-2 text-sm disabled:opacity-40">{file ? (file.kind==='image'?translate("editor.editAnimation"):translate("editor.createGifOrTrimVideo")) : translate("gallery.editor.createAnimation")}</button>}<div ref={host} style={{ display: 'contents' }} /></>
}
