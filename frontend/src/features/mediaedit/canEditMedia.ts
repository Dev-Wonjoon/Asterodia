import type { MediaSummaryDto } from '@contracts/media-v2'

type MediaEditCandidate = { kind?: string; detectedFormat?: string | null; extension?: string | null; filepath?: string }

export function animationFormat(file?: MediaEditCandidate | null): 'gif' | 'webp' | undefined {
    if (file?.kind !== 'image') return
    const formats = [file.detectedFormat, file.extension, /\.(gif|webp)$/i.exec(file.filepath ?? '')?.[1]]
    return formats.map(format => format?.replace(/^\./, '').toLowerCase()).find(format => format === 'gif' || format === 'webp')
}

export function canEditMedia(file?: MediaEditCandidate | null): boolean {
    return file?.kind === 'video' || animationFormat(file) !== undefined
}

export function galleryEditCandidate(media: MediaSummaryDto): MediaEditCandidate | undefined {
    if (media.galleryFile) return media.galleryFile
    if (media.fileCount === 1 && media.cover) return { ...media.cover, extension: media.extension }
}
