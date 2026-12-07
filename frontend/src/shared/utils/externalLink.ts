/** Validate web links without rewriting their path, query, fragment or encoding. */
export function externalWebLink(value: string | null | undefined): string | null {
    if (!value) return null
    try {
        const url = new URL(value)
        return url.protocol === 'https:' || url.protocol === 'http:' ? value : null
    } catch { return null }
}

export async function openBrowserLink(url: string): Promise<void> {
    if (!externalWebLink(url)) throw new Error('Invalid web link')
    window.open(url, '_blank', 'noopener,noreferrer')
}
