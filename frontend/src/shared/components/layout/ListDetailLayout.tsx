import { translate, useLanguage } from '@renderer/shared/i18n'
import { useEffect, useId, useRef, useState, Ref, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { blockingDialog, isComposing, isTextInput } from '../../../../../internal/webserver/web/shortcuts.js'

export function ListDetailLayout({
    children,
    listHeader,
    detail,
    detailKey,
    detailLabel,
    detailNavigation,
    onClose,
    closeDisabled = false,
    listRef
}: {
    children: ReactNode
    listHeader?: ReactNode
    detail?: ReactNode
    detailKey?: string | number | null
    detailLabel: string
    detailNavigation?: {
        canPrevious: boolean
        canNext: boolean
        position: number
        total: number
        loading: boolean
        failed: boolean
        move(step: -1 | 1): void
    }
    onClose: () => boolean | void | Promise<boolean | void>
    closeDisabled?: boolean
    listRef?: Ref<HTMLDivElement>
}): React.JSX.Element {
    useLanguage()
    const closing = useRef(false)
    const [replayTarget, setReplayTarget] = useState<HTMLElement | null>(null)
    const root = useRef<HTMLDivElement>(null)
    const panel = useRef<HTMLElement>(null)
    const restoreFocus = useRef(true)
    const closeButton = useRef<HTMLButtonElement>(null)
    const returnFocus = useRef<HTMLElement | null>(null)
    const headingId = useId()
    const [overlay, setOverlay] = useState(false)
    const open = detail != null

    useEffect(() => {
        const element = root.current
        if (!element) return
        const observer = new ResizeObserver(([entry]) => setOverlay(entry.contentRect.width < 960))
        observer.observe(element)
        return () => observer.disconnect()
    }, [])

    useEffect(() => {
        if (!open) return
        restoreFocus.current = true
        returnFocus.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null
        closeButton.current?.focus({ preventScroll: true })
        return () => {
            if (restoreFocus.current && returnFocus.current?.isConnected)
                returnFocus.current.focus({ preventScroll: true })
        }
    }, [open])

    useEffect(() => {
        if (!replayTarget || open) return
        setReplayTarget(null)
        closing.current = false
        if (root.current && replayTarget.isConnected) { replayTarget.focus({ preventScroll: true }); replayTarget.click() }
    }, [open, replayTarget])

    useEffect(() => {
        if (!open) return
        const closeOutside = (event: MouseEvent): void => {
            if (event.button !== 0 || event.defaultPrevented || closeDisabled || document.querySelector('[data-confirm-dialog]')) return
            if (closing.current) { event.preventDefault(); event.stopPropagation(); return }
            const target = event.target
            if (!(target instanceof Node) || panel.current?.contains(target)) return
            if (target instanceof Element && target.closest('[data-detail-trigger]')) return

            // Commit the close before the clicked control runs its own handler.
            // This clears the navigation guard once, without a second prompt.
            restoreFocus.current = false
            let result: boolean | void | Promise<boolean | void>
            flushSync(() => { result = onClose() })
            if (result! instanceof Promise) {
                closing.current = true
                event.preventDefault(); event.stopPropagation()
                const control = target instanceof Element ? target.closest<HTMLElement>('button,a,input,select,textarea,[role="button"]') : null
                void result.then(accepted => {
                    if (accepted === false) { restoreFocus.current = true; return }
                    // Replay only after React commits the detail close and removes its guard.
                    if (root.current && control?.isConnected) setReplayTarget(control)
                }).finally(() => { closing.current = false })
            } else if (result! === false) {
                restoreFocus.current = true
                event.preventDefault(); event.stopPropagation()
            }
        }
        document.addEventListener('click', closeOutside, true)
        return () => document.removeEventListener('click', closeOutside, true)
    }, [open, closeDisabled, onClose])

    return (
        <div
            ref={root}
            onKeyDown={(event) => {
                if (open && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault()
                    if (!closeDisabled) onClose()
                }
            }}
            className="relative flex h-full min-h-0 min-w-0 overflow-hidden"
        >
            <div
                inert={open && overlay}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
                {listHeader && <div data-list-header className="z-10 shrink-0 bg-[var(--bg-app)] px-4 pt-4 md:px-6 md:pt-6">{listHeader}</div>}
                <div ref={listRef} data-keyboard-region tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 md:p-6">
                    {children}
                </div>
            </div>
            {open && (
                <>
                    {overlay && (
                        <div className="motion-backdrop absolute inset-0 z-20 bg-black/30" aria-hidden="true" />
                    )}
                    <aside
                        data-keyboard-detail
                        data-keyboard-region tabIndex={-1}
                        ref={panel}
                        role={overlay ? 'dialog' : undefined}
                        aria-labelledby={headingId}
                        onKeyDown={event => {
                            if (!detailNavigation || event.defaultPrevented || event.repeat ||
                                event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                                isComposing(event.nativeEvent) || isTextInput(event.target) || blockingDialog()) return
                            if (event.key === 'ArrowLeft' && detailNavigation.canPrevious) detailNavigation.move(-1)
                            else if (event.key === 'ArrowRight' && detailNavigation.canNext) detailNavigation.move(1)
                            else return
                            event.preventDefault()
                            event.stopPropagation()
                        }}
                        className={
                            'motion-panel flex min-h-0 flex-col border-l border-[var(--border-line)] bg-[var(--bg-app)] ' +
                            (overlay
                                ? 'absolute inset-y-0 right-0 z-30 w-full max-w-[400px] shadow-2xl'
                                : 'w-[400px] shrink-0')
                        }
                    >
                        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-line)] px-5 py-4">
                            <h2 id={headingId} className="min-w-0 font-semibold">
                                {detailLabel}
                            </h2>
                            {detailNavigation && <nav aria-label={translate('search.searchResults')} className="ml-auto flex shrink-0 items-center gap-1">
                                <button type="button" aria-label={translate('gallery.previousResults')} title={translate('gallery.previousResults')}
                                    aria-disabled={!detailNavigation.canPrevious} onClick={() => detailNavigation.move(-1)}
                                    className="grid size-8 place-items-center rounded-lg border border-[var(--border-line)] aria-disabled:opacity-40">
                                    <ChevronLeft size={18} aria-hidden="true" />
                                </button>
                                <span aria-live="polite" className="min-w-10 text-center text-xs tabular-nums">{detailNavigation.position} / {detailNavigation.total}</span>
                                <button type="button" aria-label={translate('gallery.nextResults')} title={translate(detailNavigation.failed ? 'common.retry' : 'gallery.nextResults')}
                                    aria-disabled={!detailNavigation.canNext} onClick={() => detailNavigation.move(1)}
                                    className="grid size-8 place-items-center rounded-lg border border-[var(--border-line)] aria-disabled:opacity-40">
                                    <ChevronRight size={18} aria-hidden="true" />
                                </button>
                            </nav>}
                            <button
                                ref={closeButton}
                                type="button"
                                disabled={closeDisabled}
                                onClick={onClose}
                                aria-label={detailLabel + translate("common.suffix.close")}
                                className="rounded-lg border border-[var(--border-line)] px-3 py-2 text-sm disabled:opacity-40"
                            >{translate("common.close")}</button>
                        </header>
                        {detailNavigation?.loading && <p role="status" className="shrink-0 px-5 pt-2 text-sm">{translate('gallery.loading')}</p>}
                        {detailNavigation?.failed && <p role="alert" className="shrink-0 px-5 pt-2 text-sm">{translate('gallery.couldNotLoadTheNextPagePleaseRefresh')}</p>}
                        <div key={detailKey} className="motion-page min-h-0 flex-1 overflow-y-auto p-5">
                            {detail}
                        </div>
                    </aside>
                </>
            )}
        </div>
    )
}
