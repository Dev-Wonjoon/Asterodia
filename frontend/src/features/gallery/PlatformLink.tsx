import { useRef } from 'react'
import { getApi } from '@renderer/shared/api'
import { translate } from '@renderer/shared/i18n'
import { useConfirm } from '@renderer/shared/hooks/useConfirm'
import { useToast } from '@renderer/shared/hooks/useToast'
import { externalWebLink } from '@renderer/shared/utils/externalLink'
import { PlatformFavicon } from './PlatformFavicon'

export function platformLinkNames(names: string[] | undefined, url: string | null | undefined): string[] {
    if (names?.length) return names
    const link = externalWebLink(url)
    return link ? [new URL(link).hostname.replace(/^www\./, '')] : []
}

export function PlatformLink({ names, url, disabled, className, compact = false }: { names: string[]; url?: string | null; disabled?: boolean; className: string; compact?: boolean }) {
    const { confirm } = useConfirm(), { showToast } = useToast()
    const pending = useRef(false)
    const link = externalWebLink(url), label = names.join(', ') || '—'
    async function open() {
        if (disabled || !link || pending.current) return
        pending.current = true
        try {
            if (await confirm({ title: translate('gallery.platformLink.confirm'), message: link, confirmLabel: translate('gallery.platformLink.yes'), cancelLabel: translate('gallery.platformLink.no') })) {
                await getApi().openExternalUrl(link)
            }
        } catch { showToast(translate('gallery.platformLink.failed'), 'error') }
        finally { pending.current = false }
    }
    return <button type="button" data-platform-link data-gallery-column={compact ? undefined : 'platform'} data-action-boundary className={className + ' flex items-center rounded hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-[var(--color-primary)] ' + (compact ? 'size-6 shrink-0 justify-center p-0 [@media(pointer:coarse)]:size-11' : 'h-10 gap-1')}
        aria-label={label} title={link ? `${label}\n${link}` : label} disabled={disabled || !link || !names.length}
        onClick={event => { event.stopPropagation(); void open() }}>
        {names.length ? <><PlatformFavicon name={names[0]} />{!compact && names.length > 1 && <span aria-hidden="true">+{names.length - 1}</span>}</> : '—'}
    </button>
}
