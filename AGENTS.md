# Agent notes for grocery-list

Setup, timer, and troubleshooting are in `README.md`; the design spec is
`docs/plans/grocery-list.md`. This section covers what is easy to get wrong.

- **Public repo, public site.** GitHub Pages serves `main` through
  `.github/workflows/pages.yml`, so any push to `main` redeploys the site. Keep
  app or runtime changes on a branch and PR them; docs and test-only changes
  are fine on `main`.
- **Public data allowlist.** `sync/map.ts` emits only the `Item` fields in
  `src/types.ts`. Never add Notion page URLs, `Source`, Staples `Notes`/`Aliases`,
  or any token to `public/list.json` or the app. `list.json` stays in git history
  forever. The test "exported fields are only the allowlist" guards this.
- **`list_hash`** covers only the content (`week_start` and sections), not
  `synced_at`. It keys the checked-off state in `localStorage` and decides
  whether `list.json` is rewritten. Changing what it covers resets every user's
  checked items.
- **Checks:** `npm test` (vitest) and `npm run build` (tsc, vite, sync bundle).
  CI runs both. `npm run sync:sample` exercises the sync offline. Do not run
  `npm run sync` while developing: it needs the Notion token and rewrites
  `public/list.json`.
- **Workflows:** `sync.yml` calls `pages.yml` explicitly because pushes made
  with `GITHUB_TOKEN` do not trigger other workflows. Changes to workflow files
  need the owner's approval.
