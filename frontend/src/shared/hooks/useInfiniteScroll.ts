import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

const LOAD_MORE_DISTANCE = 20
const RAPID_SCROLL_COUNT = 3
const RAPID_SCROLL_WINDOW_MS = 250

function isRapidScroll(times: readonly number[], now: number) {
    return times.length === RAPID_SCROLL_COUNT && now - times[0] <= RAPID_SCROLL_WINDOW_MS
}

interface InfiniteScrollOptions {
    rootRef: RefObject<HTMLElement | null>
    targetRef: RefObject<HTMLElement | null>
    enabled: boolean
    onLoadMore: () => Promise<unknown>
    preservePosition?: { listKey: string; items: readonly unknown[] }
}

export function useInfiniteScroll({
    rootRef,
    targetRef,
    enabled,
    onLoadMore,
    preservePosition
}: InfiniteScrollOptions): void {
    const listKey = preservePosition?.listKey, items = preservePosition?.items
    const downwardWheels = useRef<number[]>([])
    const pendingPosition = useRef<{ root: HTMLElement; items: readonly unknown[]; top: number; rapid: boolean } | null>(null)

    // Keep tracking the gesture while loading disables the observer.
    useLayoutEffect(() => {
        const root = rootRef.current
        if (listKey === undefined || !root) return

        const trackWheel = (event: WheelEvent) => {
            if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
            const times = downwardWheels.current
            if (event.deltaY < 0) times.length = 0
            if (event.deltaY <= 0) return

            const now = performance.now()
            times.push(now)
            if (times.length > RAPID_SCROLL_COUNT) times.shift()
            const request = pendingPosition.current
            if (request && isRapidScroll(times, now)) request.rapid = true
        }
        root.addEventListener('wheel', trackWheel, { passive: true })
        return () => {
            root.removeEventListener('wheel', trackWheel)
            downwardWheels.current.length = 0
            pendingPosition.current = null
        }
    }, [rootRef, listKey, onLoadMore])

    useLayoutEffect(() => {
        const request = pendingPosition.current
        if (!request || !items || items === request.items) return

        pendingPosition.current = null
        if (items.length > request.items.length && !request.rapid && rootRef.current === request.root) {
            request.root.scrollTop = request.top
        }
    }, [rootRef, items])

    useEffect(() => {
        const root = rootRef.current
        const target = targetRef.current

        if (!enabled || !root || !target) return

        let active = true, pending = false
        const loadAtBottom = (): void => {
            if (!active || pending || pendingPosition.current || root.clientHeight <= 0 ||
                root.scrollHeight - root.scrollTop - root.clientHeight > LOAD_MORE_DISTANCE) return

            pending = true
            const request = items ? {
                root,
                items,
                top: root.scrollTop,
                rapid: isRapidScroll(downwardWheels.current, performance.now())
            } : null
            pendingPosition.current = request
            const finish = (loaded: unknown) => {
                pending = false
                if (loaded !== true && pendingPosition.current === request) pendingPosition.current = null
            }
            // The caller owns loading/error state; prevent scroll and observer
            // notifications from submitting the same page while it is pending.
            void onLoadMore().then(finish, () => finish(false))
        }

        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    loadAtBottom()
                }
            },
            {
                root,
                rootMargin: '0px',
                threshold: 0
            }
        )

        observer.observe(target)
        // The sentinel may stay visible while scrolling past the footer, so
        // entering the final 20px must also be checked on actual scroll events.
        root.addEventListener('scroll', loadAtBottom, { passive: true })

        return () => {
            active = false
            observer.disconnect()
            root.removeEventListener('scroll', loadAtBottom)
        }
    }, [rootRef, targetRef, enabled, onLoadMore, listKey, items])
}
