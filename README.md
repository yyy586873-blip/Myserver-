# MBLUE AI — Render Node Runtime (fixed diagnostics)

## Render settings
- Runtime: Node
- Root Directory: `render` (if this folder is the repository root, leave Root Directory blank)
- Build Command: `npm install`
- Start Command: `npm start`
- Environment variable: `APP_API_KEY` = one private random secret. Use the exact same value in Android `MainActivity.java`.

This package intentionally uses only `APP_API_KEY`. There is no separate ADMIN_KEY. The dashboard at `/admin` uses the same key to read logs, statistics, and the browser screenshot.

## Browser installation
`package.json` pins Playwright 1.52.0 and its postinstall script installs the matching Chromium with `PLAYWRIGHT_BROWSERS_PATH=0`. Keep the same environment variable during build and runtime (the server also sets it before requiring Playwright). In Render, use **Clear build cache & deploy** after replacing files.

## Important upstream limitation
The server checks the main website response status and reports a clear error if NoTrack returns HTTP 403. It also logs page title, final URL, selector presence, and a short page-text diagnostic if `#field` does not appear. A 403 from NoTrack means the upstream website refused the Render request; this code does not and cannot bypass that restriction. If NoTrack blocks Render/datacenter traffic, only NoTrack's operator can authorize/allow access, or you need a supported API/integration.

## API
- `GET /health` — browser status and startup error.
- `POST /api/chat` — JSON `{ "message": "..." }`, header `X-App-Key: <APP_API_KEY>`.
- `GET /api/jobs/:id` — poll job, same header.
- `/admin` — dashboard (enter the same APP_API_KEY).
- Logs, jobs, and stats are in memory and reset on Render restart. Render Free has no persistent disk by default.

## Existing Android app
Keep its existing chat UI and HTTP flow. Update only `APP_API_KEY` to the same secret configured in Render. Server URL remains your Render service URL.
