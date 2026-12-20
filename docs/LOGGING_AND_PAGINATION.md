# Logging and Pagination

This document describes the pagination contract used by the contributor list and the logging expectations around it.

## Contributor pagination

Contributor pages are fetched through `src/lib/use-infinite-contributors.ts` and consumed by `src/components/ContributorTable.tsx`. The paginated (non-infinite) variant lives in `src/lib/use-paginated-contributors.ts` and must stay consistent with the cursor semantics below.

### Cursor semantics

- Each page response carries a `nextCursor` value.
- A `nextCursor` of `null` (or `undefined`) means there are no further pages; the hook must stop requesting more pages.
- Cursors are opaque strings. They are scoped to the current organization.
- An invalid or expired cursor is surfaced as an error response rather than silently returning an empty page. The hook must expose this error to the caller and must not append partial rows.

### Deduplication

- `flattenContributorPages` flattens an array of pages into a single contributor list.
- Contributors are deduplicated by their stable identifier across page boundaries, preserving first-seen order. This prevents duplicated rows when a contributor shifts between pages during concurrent updates.

### Organization switching

- Switching organizations resets the accumulated pages and cursor state before refetching.
- A refetch triggered by an org switch must not merge rows from the previous organization into the new result set.

### Logging

- Pagination failures (including invalid-cursor responses) are logged with the organization scope and the failing cursor, never with raw auth tokens or CSRF values.
- Sensitive addresses are redacted according to the existing redaction policy before being written to logs.

## Testing

Targeted tests for the hook and `flattenContributorPages` cover:

- deduplication across page boundaries,
- stopping when `nextCursor` is `null`,
- invalid-cursor error responses,
- refetch after an org switch resetting accumulated pages.
