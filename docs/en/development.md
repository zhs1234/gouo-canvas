# Gouo Canvas development guide

[简体中文](../zh-CN/development.md) · [Documentation index](../README.md)

## 1. Requirements

- Node.js 22
- npm (the repository has `package-lock.json`; do not use yarn or pnpm for the root frontend)
- Go 1.25 when running `server/`
- Git

The frontend uses React 19, Vite 6, TypeScript, Zustand, and Tailwind CSS. The backend in `server/` is derived from One Hub and uses Go, Gin, and GORM. It has its own upstream conventions and dependencies.

## 2. Run locally

### 2.1 Start the backend

Local development can omit `SQL_DSN` to use SQLite. Redis is also optional locally.

```powershell
Set-Location server
$env:SESSION_SECRET = '<at-least-32-random-characters>'
$env:USER_TOKEN_SECRET = '<a-different-at-least-32-character-secret>'
$env:GOUO_IMAGE_PRICE_CNY = '0.10'
go run .
```

The backend listens on `http://127.0.0.1:3000` by default. Manual installs create `root` on an empty database and save a random password in `.gouo-initial-password` in the backend working directory. Change it after signing in and delete the file. Existing accounts are unchanged.

### 2.2 Start the frontend

From the repository root:

```powershell
Copy-Item .env.example .env.local
npm install
npm run dev
```

The example contains:

```dotenv
VITE_GOUO_BACKEND_URL=
VITE_GOUO_BACKEND_DEV_TARGET=http://127.0.0.1:3000
```

Open `http://127.0.0.1:5173`. Vite proxies same-origin `/api`, `/v1`, and `/panel` requests to the backend, avoiding cross-origin login-cookie setup.

### 2.3 Configure an image channel

Sign into `http://127.0.0.1:3000/panel` as an administrator, then:

1. Add an OpenAI or compatible image channel.
2. Store the upstream API key only in the backend channel.
3. Configure image channels and mappings, enable models with prices in points, capabilities, and output limits under 光构 → 光构模型 (Gouo models), and choose the default image model under 光构 → 光构设置 (Gouo settings). The client does not hard-code a model.
4. Validate generations, edits, and variations routes.
5. Use a regular account at `http://127.0.0.1:5173` to test login, generation, billing, and synchronization end to end.

## 3. Environment variables

| Variable | Read by | Description |
| --- | --- | --- |
| `VITE_GOUO_BACKEND_URL` | Frontend build/dev | Backend base URL; empty for same-origin use |
| `VITE_GOUO_BACKEND_DEV_TARGET` | Vite dev server | Local proxy target for `/api`, `/v1`, and `/panel` |

## 4. Repository layout

```text
.
├─ src/
│  ├─ components/       React components
│  ├─ hooks/            custom hooks
│  ├─ lib/              API, sync, database, and pure utilities
│  ├─ store.ts          Zustand state and action entry points
│  └─ types.ts          shared TypeScript types
├─ public/              PWA manifest, icons, and service worker
├─ scripts/             local helpers and mock API
├─ deploy/              full-stack Compose, Nginx, and env examples
├─ docs/                bilingual Gouo documentation
├─ server/              One Hub-derived backend and admin frontend
├─ Dockerfile           production public-frontend image
└─ vite.config.ts       Vite and local proxy configuration
```

Do not edit `dist/`; Vite generates it. `server/` has a separate `AGENTS.md`, which also applies before any backend change.

## 5. Data flow and persistence

- `src/store.ts` owns application state and primary actions.
- `src/lib/db.ts` wraps IndexedDB. Schema changes require a version upgrade and migration for old data.
- `normalize*` functions sanitize legacy localStorage/IndexedDB values; do not remove compatibility branches casually.
- `src/lib/serverLibrary.ts` loads the account's artworks and collections from the server, which saves generated images itself; `src/lib/serverDocuments.ts` saves canvases and Agent conversations.
- A browser cache is not a server backup. Local work that was never imported into the account exists only in the browser.

Put new pure or shared logic in `src/lib/` instead of expanding `src/store.ts`. Shared types belong in `src/types.ts`; local types belong near the top of their file.

## 6. Commands

```powershell
npm run dev
npm run build
npm test
npm run test:watch
npm run preview
```

The normal verification order is:

```powershell
npm run build
npm test
```

For Markdown-only changes, still validate links and commands. If documentation accompanies a behavior change, run build, tests, and manual checks in proportion to that change.

## 7. Pre-commit checklist

- No `.env.local`, database, log, or secret is staged.
- Documented variables, ports, and paths match code and Compose configuration.
- Chinese and English documents were updated together.
- `dist/` was not edited manually.
- The root uses npm. Only the upstream `server/web` admin project continues to use Yarn according to its own instructions.
- Build and relevant tests pass.
