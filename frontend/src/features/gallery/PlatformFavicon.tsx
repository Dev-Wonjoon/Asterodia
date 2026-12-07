import { useState } from 'react'
import youtube from '@renderer/assets/platforms/youtube.png'
import instagram from '@renderer/assets/platforms/instagram.ico'
import pinterest from '@renderer/assets/platforms/pinterest.png'
import weverse from '@renderer/assets/platforms/weverse.png'
import x from '@renderer/assets/platforms/x.ico'
import twitch from '@renderer/assets/platforms/twitch.png'

// Bundle official favicons once; gallery rows never make third-party requests.
const favicons = new Map([
    ['youtube', youtube], ['youtube.com', youtube], ['youtu.be', youtube],
    ['instagram', instagram], ['instagram.com', instagram],
    ['pinterest', pinterest], ['pinterest.com', pinterest],
    ['weverse', weverse], ['weverse.io', weverse],
    ['x', x], ['x.com', x], ['twitter', x], ['twitter.com', x],
    ['twitch', twitch], ['twitch.tv', twitch],
])

export function PlatformFavicon({ name }: { name: string }) {
    const src = favicons.get(name.trim().toLowerCase().replace(/^www\./, ''))
    const [failedSrc, setFailedSrc] = useState<string | null>(null)
    if (!src || failedSrc === src) return <svg data-platform-fallback className="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="18" rx="3" />
        <path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 1.5-2.5 1.5-2.5 3.5" />
        <path d="M12 16.5h.01" />
    </svg>
    return <img src={src} alt="" aria-hidden="true" className="size-4 shrink-0 object-contain" loading="lazy" decoding="async" draggable={false} onError={() => setFailedSrc(src)} />
}
