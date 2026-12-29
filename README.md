# Gouo Canvas

[简体中文](./README.zh-CN.md) · **English** · [Documentation](./docs/README.md)

An AI creation app with three workspaces: image generation, an infinite canvas, and Agent. A Go backend derived from One Hub manages accounts, points (1 CNY = 100 points), and cloud libraries. Platform API keys stay on the server; the admin panel is for administrators only.

- **Generate images**: text-to-image generation, reference-image and masked editing, and library management.
- **Canvas**: reuse Infinite Canvas's interface and interactions to organize images, text, and connections across projects.
- **Agent**: a centered composer before the first message, then a conversation with a bottom composer. Chat, submit image tasks, and edit a linked canvas through the platform API, without installing local Codex or Claude.

<img src="./public/gouo-logo-512.png" alt="Gouo Canvas logo" width="192" />

[Live demo](https://canvas.wcnmb.top/) — an account is required; image generation is charged in points.

## Preview

Captured from a local demo environment in October 2026 with demo accounts and data; the artwork was drawn for the documentation, not produced by a model. More screenshots are in the [user guide](./docs/en/user-guide.md) and [backend guide](./docs/en/backend.md#3-admin-panel).

| Creation | My works |
| --- | --- |
| ![Creation page](./docs/images/screenshots/client-create.webp) | ![My works](./docs/images/screenshots/client-works.webp) |
| **Canvas** | **Agent** |
| ![Canvas](./docs/images/screenshots/client-canvas.webp) | ![Agent](./docs/images/screenshots/client-agent.webp) |
| **User center** | **Admin: Gouo models** |
| ![User center](./docs/images/screenshots/client-user-center.webp) | ![Gouo models](./docs/images/screenshots/panel-gouo-models.webp) |

## Get started

On a fresh Ubuntu or Debian server, use the [browser installer](./docs/zh-CN/deployment/wizard.md) (Chinese). It defaults to native installation with SQLite. Docker with MySQL and Redis is also available. Complete the [production checklist](./docs/en/deployment/checklist.md) before enabling signups or payments.

Requires Node.js 22, npm, Git, and Go 1.25. Local setup, deployment, and checks are in the guides below.

- [Development guide](./docs/en/development.md) — local setup and frontend variables
- [Deployment overview](./docs/en/deployment/index.md) — [Docker Compose](./docs/en/deployment/docker.md), [manual Linux](./docs/en/deployment/manual.md), [production checklist](./docs/en/deployment/checklist.md)
- [User guide](./docs/en/user-guide.md) · [Backend](./docs/en/backend.md) · [Testing and mock API](./docs/en/testing.md) · [Changelog](./CHANGELOG.md)
- Environment examples: [`.env.example`](./.env.example) · [`deploy/.env.example`](./deploy/.env.example)

`server/docs/` belongs to upstream One Hub. Use the Gouo guides above for this project.

### Data upgrades and disabling entries

Browser IndexedDB upgrades to **DB 5**, adding canvas project storage while preserving existing tasks, images, and raw legacy conversation records. Only supported conversation formats appear in the new interface; legacy records are not executed automatically. **ZIP 4** backups include tasks, images, canvases, and supported Agent conversations, and still accept ZIP 2 and 3 imports. Unsupported legacy conversation records remain in the browser and are excluded from new ZIP exports.

Before upgrading, back up browser work and the backend database and asset directory. To roll back the interface, set `VITE_CANVAS_ENABLED=false` or `VITE_AGENT_ENABLED=false`, then rebuild and deploy (restart the server in development). This closes the corresponding entries and preserves documents. Keep the current data layer: do not lower `DB_VERSION`, clear browser storage, or overwrite it with an older implementation that may fail to open DB 5. These flags control frontend entries, not backend authorization.

## License

The frontend is derived from [GPT Image Playground](https://github.com/CookSleep/gpt_image_playground) (MIT). The backend is derived from [One Hub](https://github.com/MartialBE/one-hub) (Apache-2.0); original notices stay in [LICENSE](./LICENSE) and `server/`. The canvas reuses [Infinite Canvas](https://github.com/basketikun/infinite-canvas) at commit `dab19adc0847e32e39b7fc8ff90cb392561fb826` ([license](./src/lib/canvas/LICENSE.infinite-canvas), [adaptations](./src/lib/canvas/UPSTREAM.md)). Distribution includes the [third-party notices](./public/third-party-notices.txt).
