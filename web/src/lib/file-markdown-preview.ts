export type MarkdownPreviewMode = 'source' | 'preview'

export const MARKDOWN_PREVIEW_MODE_STORAGE_KEY = 'hapi.filePreview.markdownMode.v1'
export const DEFAULT_MARKDOWN_PREVIEW_MODE: MarkdownPreviewMode = 'preview'

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
    apng: 'image/apng',
    avif: 'image/avif',
    bmp: 'image/bmp',
    gif: 'image/gif',
    ico: 'image/x-icon',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    svg: 'image/svg+xml',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    webp: 'image/webp'
}

export function resolveImageMimeType(path: string): string | null {
    const parts = path.split('.')
    if (parts.length <= 1) return null
    const ext = parts[parts.length - 1]?.toLowerCase()
    if (!ext) return null
    return IMAGE_MIME_BY_EXTENSION[ext] ?? null
}

export type MediaPreviewKind = 'pdf' | 'audio' | 'video'

const MEDIA_PREVIEW_BY_EXTENSION: Record<string, { kind: MediaPreviewKind; mimeType: string }> = {
    pdf: { kind: 'pdf', mimeType: 'application/pdf' },
    mp3: { kind: 'audio', mimeType: 'audio/mpeg' },
    wav: { kind: 'audio', mimeType: 'audio/wav' },
    ogg: { kind: 'audio', mimeType: 'audio/ogg' },
    m4a: { kind: 'audio', mimeType: 'audio/mp4' },
    flac: { kind: 'audio', mimeType: 'audio/flac' },
    mp4: { kind: 'video', mimeType: 'video/mp4' },
    webm: { kind: 'video', mimeType: 'video/webm' },
    mov: { kind: 'video', mimeType: 'video/quicktime' },
}

export function resolveMediaPreview(path: string): { kind: MediaPreviewKind; mimeType: string } | null {
    const parts = path.split('.')
    if (parts.length <= 1) return null
    const ext = parts[parts.length - 1]?.toLowerCase()
    if (!ext) return null
    return MEDIA_PREVIEW_BY_EXTENSION[ext] ?? null
}

function isBrowser(): boolean {
    return typeof window !== 'undefined' && typeof document !== 'undefined'
}

function safeGetItem(key: string): string | null {
    if (!isBrowser()) {
        return null
    }
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function safeSetItem(key: string, value: string): void {
    if (!isBrowser()) {
        return
    }
    try {
        localStorage.setItem(key, value)
    } catch {
        // Ignore storage errors
    }
}

function safeRemoveItem(key: string): void {
    if (!isBrowser()) {
        return
    }
    try {
        localStorage.removeItem(key)
    } catch {
        // Ignore storage errors
    }
}

export function isMarkdownFile(path: string): boolean {
    const parts = path.split('.')
    if (parts.length <= 1) {
        return false
    }
    const ext = parts[parts.length - 1]?.toLowerCase()
    return ext === 'md' || ext === 'mdx'
}

function parseMarkdownPreviewMode(raw: string | null): MarkdownPreviewMode {
    if (raw === 'source' || raw === 'preview') {
        return raw
    }
    return DEFAULT_MARKDOWN_PREVIEW_MODE
}

export function getInitialMarkdownPreviewMode(): MarkdownPreviewMode {
    return parseMarkdownPreviewMode(safeGetItem(MARKDOWN_PREVIEW_MODE_STORAGE_KEY))
}

export function persistMarkdownPreviewMode(mode: MarkdownPreviewMode): void {
    if (mode === DEFAULT_MARKDOWN_PREVIEW_MODE) {
        safeRemoveItem(MARKDOWN_PREVIEW_MODE_STORAGE_KEY)
        return
    }
    safeSetItem(MARKDOWN_PREVIEW_MODE_STORAGE_KEY, mode)
}
