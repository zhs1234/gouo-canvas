# Gouo Canvas delivery plan, December 22, 2026 to January 18, 2027

Start from [bbfa644](https://github.com/zhs1234/gouo-canvas/commit/bbfa64422b0fafe4ef38df69f307a10bb0ff741d). Dates are targets. The release decision depends on the checks below. Keep React, Go, One Hub, existing document formats and the shared submission path for Generate, Canvas and Agent. Defer v2, service extraction and a complete admin rewrite.

Allocate 35% of engineering time to reliability, 30% to focused refactoring, 20% to navigation and admin simplification, and 15% to a product photography workflow. Treat all metrics as targets until measured.

## December 22 checkpoint

Local commit `b6f2192` on `codex/reliability-20261222` adds missing-only retries, original-result recovery, price reconfirmation and a separate replacement work. No push, merge or deployment.

- A1. At #95 revision `3ae991c`, 26 targeted Go tests and vet on four packages passed. Two additional image storage and ownership tests passed with only their temporary directories redirected via a Go test overlay. SQLite and mocked callbacks were used.
- A2–A3. The production client build, 526 tests in 59 files and the mock API self-test passed. Regression coverage includes repeated confirmation, stale prices, account changes, persistence failure and restoring original positions.
- A4. The combined client with the four client files from #95 built and passed 527 tests, including the built password reset assets. The offline run used upstream qrcode-generator 2.0.4 and cached optional @types/node 22.20.3 and undici-types 6.21.0. The tracked lockfile is unchanged. Rerun locked CI before merging. Vite flagged the main and canvas chunks over 500 kB.

## Week 3 brought forward on December 22

- C1. The workspace now has illustrated mode controls, Agent draft shortcuts and filterable templates. Reuse still opens Generate. The client built and all 528 tests in 60 files passed.
- C2. The admin sidebar has four searchable groups. Gouo settings has five tabs. All 24 page URLs and role flags match the previous configuration. The admin build passed.
- C3. Component rendering passed for 12 combinations of simulated role, theme and invoice visibility. Desktop and phone checks for first use, reuse, tab switching and saving, plus real test account checks, remain open. The offline demo uses sample data.

Defer minor issues and internal refactoring. Complete A4 before release, including multi-device sync, recovery, payment reconciliation, database migration and backend CI. No production model or payment was invoked.

## Week 1 · December 22–28

- A1. Verify [#95](https://github.com/zhs1234/gouo-canvas/pull/95) independently. Charge a direct API request for delivered images using its original exchange rate. Refund user and token balances for missing images. Check duplicate callbacks, price changes, historical orders and reminders at settlement. Record the database used.
- A2. Extract retries. Offer missing images, a separately priced full rerun and reuse of the original settings. For four images at 20 points each with one failure, the first charge should be 60 points and one successful replacement should take the total to 80.
- A3. Query each failed request by its original index. Restore existing results before asking for payment. Uncertain status must never trigger automatic generation. Check stale quotes, double clicks, account changes and local persistence errors.
- A4. Test the combined changes with simulated payments, cancellation, reloads, multiple tabs, synchronization and trash recovery. Compare request IDs, output positions and ledger entries. Separately rehearse database migration, concurrency on MySQL and the deployment database. Mock callbacks alone cannot certify production payments.

## Week 2 · December 29–January 4

- B1. Isolate task timeout and recovery decisions after A2 and A3 are covered. Keep exports stable. Stopped requests must not silently reissue.
- B2. Extract file drop, touch sorting and replacement from InputBar. Verify paste, mentions, mask target ordering and drafts edited during submission.
- B3. Use two accounts in two tabs to exercise collections, imports, old IndexedDB records, cloud conflicts, trash and legacy canvases. Verify asset ownership and positions. Rehearse migrations before changing storage.

## Week 3 · January 5–11

- C1. Measure first-time and repeat submission steps across Agent, Generate and Canvas. Preserve deep links from editing and reuse.
- C2. Map routes and role requirements before grouping common settings. Move rarely used controls into advanced navigation without removing routes or changing authorization.
- C3. Check customer, admin and super-admin access, dark and light themes, mobile screens, payments, model changes and asset lookup. Review #88 and #87 separately.

## Week 4 · January 12–18

- D1. Prototype one hero image and three secondary images sharing references and art direction. Allow item-level edits, a cost preview and cancellation.
- D2. Track each item separately. Restore its own prompt and parameters on retry. Start with simulated models.
- D3. Compare usable output count, time and cost against manual execution. Check shape, color, logos, text and background by hand. Keep the trial internal until results are consistent.

## Release and rollback

Keep independent changes reversible. Run the client build, tests and type check, build the admin panel, then run Go tests and vet. Record toolchain differences, skipped checks and CI evidence. Back up data and images and rehearse recovery before staging. Block release for duplicate charges, inconsistent balances, cross-account writes, lost assets or broken imports. Stop new affected requests, keep read-only recovery available and roll back the application while retaining the ledger and compatible columns. Reconcile pending orders individually without replaying payments.

Review deduplicated charges, refunds, unresolved requests, recovered results, replacements, full reruns and successful deliveries each week. Do not log prompts, raw images or payment credentials.
