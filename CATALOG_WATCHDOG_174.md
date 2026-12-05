# Catalog watchdog #174

The 2026-12-05 watchdog report identifies `jau-mvv8mm49` and
`jau-mwgkjvta` as missing, and `wix-003`, `wix-136`, and `wix-145` as
unexpected. These are observations from that run, not a permanent blocklist.
The product names and actual reason each missing ID is suppressed require a
live products-table and deletion-ledger audit.

On a successful products-table read, the catalogue now uses only database IDs:
seed or local-only rows cannot reappear, and distinct live IDs are not folded
on name/slug/SKU. Same-ID local photo/optional-field enrichment and explicit
local/durable deletion guards remain. The existing local fallback still applies
when Supabase is unreachable; it is not a live verification of publication.
A shared public slug gets an ID-qualified product link. Automatic remirroring
of unmatched local rows is disabled because an old local row cannot be
reliably distinguished from a deliberately hard-deleted row. Explicit product
saves in production already require a confirmed Supabase write; local-only
rows should be reviewed before an operator imports or remirrors them.

No product is deleted, restored, or switched online by this change. After
release, allow Render to deploy, dispatch the Catalog watchdog on `main`, and
inspect its log and the public product pages before closing the issue. The
watchdog still checks both online IDs and Wix row provenance and retains its
existing missing-streak tolerance; a green unit test is not a live pass.
