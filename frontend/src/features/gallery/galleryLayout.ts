// Header, rows and virtual slots share the same details geometry at every width.
export const GALLERY_DETAILS_MIN_WIDTH = 0
export const GALLERY_DETAILS_ROW_HEIGHT = 64
// Container queries hide low-priority fields in the header and rows together.
export const GALLERY_DETAILS_COLUMNS = 'var(--gallery-details-columns, minmax(0,1fr) 64px 84px 144px 64px 76px var(--gallery-detail-action-width,120px))'
