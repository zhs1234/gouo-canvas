# Gouo Canvas backend integration

[简体中文](../zh-CN/backend.md) · [Documentation index](../README.md)

Gouo Canvas uses a Go service derived from One Hub for accounts, balance, API relay, and the cloud library. `server/` retains upstream licenses, the admin frontend, and general provider capabilities; the public Gouo frontend uses only the product routes that are integrated here.

## 1. Request flow

```text
Register/sign in
  POST /api/user/register
  POST /api/user/login
          ↓ server session cookie
Obtain the user's relay token
  GET /api/token/playground
          ↓ user-scoped token
Read available models and quotes
  GET /api/gouo/models (X-Gouo-Token)
          ↓ model, capabilities, price version
Image request
  POST /v1/images/generations
  POST /v1/images/edits
  POST /v1/images/variations
          ↓
One Hub selects a channel, calls upstream, records usage, and settles balance
```

The browser never receives the platform's upstream API key. It holds only the current user's relay token, limiting exposure to that user's account, permissions, and balance. The token is still sensitive and must not be logged or shared.

## 2. Local integration

Run the backend with SQLite:

```powershell
Set-Location server
$env:SESSION_SECRET = '<at-least-32-random-characters>'
$env:USER_TOKEN_SECRET = '<a-different-at-least-32-character-secret>'
go run .
```

Frontend `.env.local`:

```dotenv
VITE_GOUO_BACKEND_URL=
VITE_GOUO_BACKEND_DEV_TARGET=http://127.0.0.1:3000
```

Local Vite and production Nginx preserve the same routing semantics: `/api` handles accounts and the library; `/v1` handles model relay. Prefer one origin in production. Set `VITE_GOUO_BACKEND_URL` only for an intentional cross-origin design, together with correct cookie, CORS, and HTTPS configuration.

Same-origin sessions default to `HttpOnly; SameSite=Strict`. For a frontend at `https://app.example.com` and a backend on a separate site, build the frontend with `VITE_GOUO_BACKEND_URL=https://api.example.net` and configure the backend:

```dotenv
GOUO_ALLOWED_ORIGINS=https://app.example.com
SESSION_COOKIE_SECURE=true
SESSION_COOKIE_SAME_SITE=none
```

Origins must be exact `http(s)://host[:port]` values, comma-separated, without trailing slashes, paths, or wildcards. Invalid settings prevent startup; `none` requires both Secure and an origin allowlist. The reverse proxy must overwrite and correctly forward `Host` and `X-Forwarded-Proto`, with HTTPS at the browser entry point. Account API credentials are allowed only for listed origins. Cross-site requests without Origin are rejected; in `none` mode, session-bearing requests without Origin also require `Sec-Fetch-Site: same-origin`. Only existing GitHub/Lark/OIDC GET callbacks, which validate session state, are exempt. Browsers that block third-party cookies still require a same-origin proxy. Compose passes these three variables; YAML uses their lowercase equivalents.

The backend rate-limits sign-in, registration and verification emails by client IP and supports per-token IP allowlists. It reads the client IP from `X-Forwarded-For` only for requests coming from `TRUSTED_PROXIES` (`trusted_proxies` in YAML). The default covers loopback and private networks, which fits Nginx on the same host or container network. If the reverse proxy runs at another public address, add its address or CIDR (comma-separated). If the backend faces the internet directly, set it to empty. Behind a platform such as Cloudflare, use `trusted_header` (for example `CF-Connecting-IP`) instead. The backend trusts that header whenever it is present, without checking where the request came from, so the origin must be reachable only through that platform (firewall allows only the platform's ranges, `PUBLIC_PORT` bound to loopback or a private network). Otherwise anyone can connect directly with the header set, spoof their IP, and bypass rate limits and token IP allowlists.

## 3. Admin panel

The backend serves the admin panel at `http://127.0.0.1:3000/panel` by default. Manual installs create `root` on an empty database and save a random password in `.gouo-initial-password` in the backend working directory. Change it after signing in and delete the file. Existing accounts are unchanged.

Only administrators can sign in to the admin panel. Regular users are rejected at its login form, a regular user who already has a session is signed out when opening it, and the admin login page has no registration link. Regular users use only the Gouo client. Balances, logs, statistics, charts, and input hints in the panel are shown in points (1 CNY = 100 points); [section 4](#4-model-specific-image-billing) explains the server-side accounting.

The sidebar groups pages under Overview, Gouo operations, Billing & history and Advanced. Search lists only pages visible to your role. Advanced opens automatically when you navigate to one of its pages.

Under **光构运营** (Gouo operations), open users, Gouo models, channels, image billing, storage or Gouo settings. The settings tabs cover creation, Agent and skills, online top-up, redemption and support, and the cloud library. Switching tabs preserves edits. The footer shows the pending change count. **保存全部修改** saves changes across all tabs.

> Screenshots come from a local demo environment with demo data.

### 3.1 Gouo settings

![Gouo settings before the redesign](../images/screenshots/panel-gouo-settings.webp)

**光构设置** collects the settings that act directly on the client. Any administrator can change them (the system-settings API is still root only); they take effect when users return to or reload the client:

- **创作页公告** (announcement): a single line of up to 200 characters at the top of the client's creation page. Leave it blank to hide the banner. A dismissed announcement reappears when its text changes.
- **默认图片模型** (default image model): chosen from enabled models; see [section 4](#4-model-specific-image-billing).
- **兑换码获取说明** (redemption instructions), **客服联系方式** (support contact), and **购买兑换码链接** (link to buy codes): shown on the user center's **充值/定价** (Top up / Pricing) page. The instructions appear below the code input; support contacts appear one per line under **联系客服** (Contact support); a purchase link (for example a card shop URL) adds a **购买兑换码** (Buy codes) button to the redemption card. http(s) URLs in the text are clickable, and an image URL on its own line (such as a WeChat QR code) is shown as an image. All three default to blank.
- **在线充值** (online top-up): the on/off switch, points packages (up to 12, each with a price, points, and bonus points), and whether custom amounts are allowed with their minimum and maximum (whole CNY, 1–100000; a custom amount credits 100 points per CNY). See [section 3.4](#34-redemption-codes-and-online-top-up).
- **余额提醒阈值（积分）** (balance reminder threshold, in points): 100 by default. Below this balance the client header marks the balance as low; when a charge takes the balance across it, or the balance runs out (image requests are checked once the charge is confirmed; refunded failures do not count), users with a bound email get one reminder email (requires the email service). Set 0 to remind only when the balance runs out.
- **开放画布** (canvas) and **开放 Agent** (Agent): when switched off, the client hides the corresponding entry points (the mode switch on the creation page, "My canvases" or "Agent conversations" in the sidebar, and the Agent button inside canvases), and visiting their addresses returns to the creation page. Saved canvases and conversations are kept. With Agent off, the Agent model catalog is empty. On text endpoints the client's platform token may only call `/v1/chat/completions` (Agent chat); other text endpoints are rejected so they cannot bypass a model's per-reply token limit. The build variables `VITE_CANVAS_ENABLED` and `VITE_AGENT_ENABLED` remain the upper limit: an entry disabled at build time cannot be turned on from the panel.
- **一次最多生成张数** (max images per submission): 1–10. Limits how many images the client submits at once on the creation page, canvas, and Agent; each image is still billed as a single-image request. This is a client submission limit; the images per HTTP request are bounded by each model's "maximum images per request".
- **默认 Agent 模型** (default Agent model): the chat model new conversations start with, chosen from models that qualify for the Agent (step 10 in 3.8). When unset or unavailable to the user, the first model in the catalog is used.
- **Agent 附加提示词** (extra Agent prompt): up to 4000 characters appended after the built-in rules to add tone, brand, or business requirements. It cannot relax the billing confirmation, tool, or safety rules, and applies from the next conversation turn.
- **开放技能** (enable skills), **允许用户导入技能** (allow skill import), **允许所有用户从 GitHub 链接导入** (GitHub import for everyone): skills are written methods for the Agent. The client ships 9 built-in skills and users can import more (see "Skills" in the user guide).
  - With skills off, the Agent no longer lists or uses skills, the client hides the skill entry points, and the server rejects skill document writes. Imported skills are kept.
  - With import off, the client hides the import controls. This switch is enforced in the client only.
  - GitHub import reads public repositories directly from the browser. Administrators can always use it; the third switch opens it to all users.
  - Imported skills are stored as `skill` documents under `/api/gouo/skills`. Like canvases and conversations, they count toward user storage and are purged after the recycle-bin retention period once deleted.
- **云端作品库** (cloud library): the on/off switch, default per-user storage (GB), per-file upload limit (1–100 MB), and recycle-bin retention (1–30 days); see [section 5](#5-cloud-library). Check the total request limit `GOUO_MAX_REQUEST_MIB` (128 MiB by default) and any proxy or CDN limits when increasing the per-file limit.

The bottom of the page shows whether registration and password sign-in are open. Change them under Settings → System (root only); the client follows them: with registration closed, **免费注册** shows "registration is not open" and the sign-in page hides its registration link; with password sign-in closed, the sign-in page says sign-in is paused.

### 3.2 Gouo models

![Gouo models](../images/screenshots/panel-gouo-models.webp)

**光构模型** lists models that are priced or configured on a channel, with their price, capabilities, supporting channels and groups, and whether (and why) clients can see them. Enable, edit, withdraw, set or clear the default model directly here. The page has two tabs, 图片模型 (image models) and Agent 模型 (Agent models), and the backend sorts models into them by type: an enabled image model or a listed Agent model keeps its current role; otherwise a model is an image model when its model info declares image-only output or its name contains image, dall-e, flux or similar words, and a text model when its model info declares text output or its name is a recent mainstream text model such as gpt-5, claude, gemini, deepseek, qwen, glm, kimi, or doubao. Remaining token-billed models count as text, and anything still unclassified appears in both tabs. A model cannot be an image model and an Agent model at the same time; withdraw it from the other tab first. Price management likewise refuses to enable a listed Agent model as an image model. Each tab lists only its own kind of model with a channel until you turn on "显示全部模型" (show all models); models of the other kind then carry a type label.

Agent model prices are entered in points per million tokens. Once you save a price there, upstream price sync no longer changes it; withdrawing a model or changing only its sort order or reply limit does not lock the price. Per-request priced models show points per request and are left out of the client Agent catalog, which shows prices per million tokens. Entering prices switches the model to token billing and requires both input and output prices; leaving both fields empty keeps per-request billing and saves only the other fields.

![Editing a Gouo model](../images/screenshots/panel-gouo-model-edit.webp)

The edit dialog has these fields:

- **基础价（积分/张）** (base price, points per image), with the CNY equivalent shown below.
- **单次请求最多输出张数** (maximum images per request): limits `n` only for direct API calls; the Gouo client splits images into single-image requests.
- **支持参考图编辑** (reference edits), **支持遮罩编辑** (mask edits, requires reference support), and **原生透明背景** (native transparent background; output must be PNG or WebP).
- **支持的分辨率** (supported resolutions): tick the 1K/2K/4K tiers the upstream actually supports. The client shows only those tiers; with none ticked, only automatic size is available.
- **开放的画质** (enabled quality levels): ticking only low, medium, and high means no restriction. Extra-high (xhigh) and maximum (max) cost far more than high and must be ticked to be offered. Auto quality is offered only when high is enabled.
- **价格系数** (price factors): one factor per tier and per quality level (greater than 0, at most 100, default 1). Price per image = base price × tier factor × quality factor; see [section 4](#4-model-specific-image-billing).

Withdrawing a model keeps its price. The single-model editor in the price management page offers the same Gouo fields.

The Agent model dialog also has **缓存命中输入价格（积分/百万 token）** (cache-hit input price, points per million tokens). Every Agent request resends the system prompt and tool definitions, so cache hit rates are high. Enter the upstream cache-hit discount (for example 5% of the list price); when unset, cache hits are charged at the full input price. Cache-hit tokens reported by the upstream (including DeepSeek's `prompt_cache_hit_tokens`) are billed at this price.

### 3.3 Users and points

![Adjusting a user's points](../images/screenshots/panel-users.webp)

The user list shows balances and usage in points. **增减积分** (Adjust points) in a user's menu takes the change in points and shows the equivalent quota. Submitting writes a "管理员增减用户积分" (admin adjusted points) log that the user also sees in the client's usage records.

### 3.4 Redemption codes and online top-up

![Creating redemption codes](../images/screenshots/panel-redemption.webp)

Redemption codes can add points to any account, so only root can list, create, edit or delete them; the 兑换 (Redemption) menu is hidden from other admins. When creating codes, enter points in **按积分填写** (Enter in points); the quota is calculated automatically and rounded up so the credited balance is never below the entered points, and the quota field shows the approximate points. Up to 100 codes can be created at once; creating several downloads a text file. Redeemed points are credited immediately and logged as "兑换码 #ID 充值 N 积分" (code #ID added N points).

Online top-up sells points packages priced in CNY and is separate from One Hub's original USD-unit top-up page:

1. Under **财务与记录 → 支付 → 网关设置** (Billing & history → Payment → Gateway settings, root only), add and enable a payment gateway (epay, Alipay, WeChat Pay, or Stripe; gateways other than Stripe must use CNY). Fill in the merchant details the gateway requires, and optionally set fees.
2. Under **设置 → 系统设置**, set **服务器地址** (Server address) to the client's public HTTPS address. Payment callbacks and the return after payment use it; a gateway can also set its own callback domain.
3. In **光构设置**, turn on **开放在线充值** (Enable online top-up) and configure packages. If the switch is on but no gateway is enabled, the panel warns and the client hides online top-up.

The price and credited points of an order are computed only from the current server settings, and packages do not stack with the system top-up discount. After a callback passes signature verification, the points are credited and a top-up log is written; repeated notifications for the same order credit nothing more. Orders are listed under **财务与记录 → 支付 → 订单列表** (Billing & history → Payment → Order list), and users see their own orders under **最近充值订单** (Recent top-up orders). Before opening it, verify callbacks, repeated notifications, failures, and reconciliation with a small real payment.

### 3.5 Image billing

![Image billing](../images/screenshots/panel-gouo-billing.webp)

**图片账务** lists every image charge with its user, channel, model, unit price (points), status, and log. Any request that does not return an image to the user (upstream failure, timeout, disconnect, or a result-save or settlement failure) is refunded automatically. Legacy "待核对" (awaiting review) rows from older versions are refunded by the scheduled job, or an administrator can record evidence and settle or refund them manually. See [section 4](#4-model-specific-image-billing).

### 3.6 Gouo storage

![Gouo storage](../images/screenshots/panel-gouo-storage.webp)

**光构存储** shows total assets, image assets, work tasks, works in the recycle bin, and active users, plus each user's usage, share, and quota. You can change one user's quota (not below their current usage) and browse their works. The default quota and asset directory come from environment variables; see [section 5](#5-cloud-library).

### 3.7 Logs

![Logs](../images/screenshots/panel-logs.webp)

The log page filters by type (top-up, consumption, management, system), user, model, channel, and time, and shows quota in points. Newly written redemption, gift, admin adjustment, online top-up, and task compensation logs also use points in their text.

### 3.8 Recommended first-time setup

1. Create a separate day-to-day administrator account.
2. Add an OpenAI or compatible image channel. Store its API key only in the channel.
3. Configure image models and channel mappings, then enable models in **光构模型** with a price in points, reference/mask support, and an output limit. The client shows the public model ID used in requests; there is no separate display name.
4. In **光构设置**, set the default image model, redemption instructions, purchase link, support contact, and balance reminder threshold, and publish an announcement if needed.
5. Validate the generations, edits, and variations routes.
6. Validate per-model pricing, successful charges, failure refunds, price-change confirmation, and insufficient-balance rejection.
7. Configure the new-user gift (inputs show the points equivalent), redemption codes, registration policy, and rate limits.
8. If online top-up is planned, add a gateway and packages as in [section 3.4](#34-redemption-codes-and-online-top-up), then validate the payment provider, callback signatures, abnormal orders, and reconciliation before turning on **开放在线充值**. Payment callbacks are always verified with the gateway's current configuration: to switch merchants (a different app ID, merchant ID, or platform public key), add a new gateway and disable the old one, keeping it until its orders are completed or closed. Otherwise callbacks from the old merchant for orders created before the change fail verification and are not credited.
9. Confirm in **光构存储** that the asset directory is writable, and check user storage.
10. For the Agent, set a text model's info in Model details so that `output_modalities` includes `"text"` and `tags` includes `"tools"` (add `"image"` to `input_modalities` for vision), price it, and give it a channel that supports streaming tool calls.

### 3.9 Registration checks and Turnstile

Registration reads backend status to display email verification and Cloudflare Turnstile. A status failure shows a retry action instead of skipping required verification. Configure `TurnstileCheckEnabled`, `TurnstileSiteKey`, and `TurnstileSecretKey` in the backend and allow the actual frontend hostname in Cloudflare. The public site key enables challenges for registration, verification emails, password-reset emails, and account email binding; the secret stays on the server. Expired or failed challenges can be retried and refresh after submission. Custom CSP must allow scripts and frames from `https://challenges.cloudflare.com`. Tokens are sent to the existing backend Siteverify middleware; a client callback alone is not proof of verification. See [client rendering](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/) and [server validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/). The public Gouo sign-in page has no OAuth entry points.

Turnstile keeps the existing backend session policy: the first successful verification stores `turnstile=true` in the session, and later requests in that session reuse it without another Siteverify call. Refreshing the frontend token after each request does not change this server policy.

In product mode the client does not import service-address parameters such as `apiUrl`/`apiKey` from links or remote config URLs; it only removes them from the address bar.

## 4. Model-specific image billing

Generation, edit, and variation routes charge the public model's CNY selling price per successful HTTP request. The existing `Price` table holds its enabled state, price, capabilities, and output limit. In 光构模型 (Gouo models), tick the resolution tiers (1K/2K/4K) the upstream supports; the client shows only those tiers, a model with none ticked offers only automatic size, and the server validates each size by the tier its pixel count falls into. Price per image = base price × tier factor × quality factor: automatic size counts as the 1K tier, automatic quality as high, and unset factors as 1, so a model whose factors are all 1 has one price for every size and quality. Generation and editing share the same price. Group multipliers and upstream model mappings do not change that selling price. Edit and variation routes accept only `multipart/form-data`: reference images count against the model's limit by the actual number of `image` and `image[]` files in the form, and files under any other field name are rejected.

These legacy settings seed the default model only on the first migration. Change later prices in the admin UI:

```dotenv
GOUO_IMAGE_PRICE_CNY=0.10
GOUO_IMAGE_MODEL=gpt-image-2
```

- Users only ever see points (积分): **1 CNY = 100 points**. The client shows balance, unit prices, estimated charges, usage records, and CSV in points; the admin "光构模型" page, price editor, and Gouo billing records take and show prices in points, and the redemption-code dialog and the user "增减积分" (adjust points) dialog accept points and convert them to quota; every other balance, log, statistic, chart, and settings hint in the admin UI is shown in points too. Newly written billing log text (redemption, signup/invite gifts, admin adjustments, online top-ups) and the low-balance email also use points; the client hides legacy log text written in dollars or raw quota and still shows the amount in points. Server-side accounting is unchanged: it still stores CNY prices and converts them to quota with the formula below, so no data migration is needed and existing balances are only displayed in points.
- Migration enables only the previous default model and price, with reference/mask support and an output limit of **1 image**. Increase the limit after checking upstream costs. The limit applies to `n` in a single HTTP request; it does not cap the total images the product client generates, because the client splits them into single-image requests. It preserves balances and historical artworks, never enables other models automatically, and never re-enables a removed or disabled default on restart.
- The models available to clients are managed in 光构运营 → 光构模型; see [section 3.2](#32-gouo-models).
- The client's default model is set with "设为默认" (Set default) on that page or in 光构运营 → 光构设置 → "默认图片模型" (Gouo settings → default image model). It is used when the user has not picked a model or the picked model is no longer available; when empty or unavailable to the user, the first model in the catalog is used. Changes apply immediately to users who never picked a model. The client does not hard-code a model; nothing is selected until the catalog loads. Manual choices are remembered per account and survive login/token refresh. Tasks and retries retain their original model.
- `GET /api/gouo/models` requires the login cookie and that account's relay token in `X-Gouo-Token`. It intersects enabled models, valid prices, the actual token allowlist, and channels available to its groups. Missing prices and disabled models fail closed instead of falling back to generic pricing.
- The client submits `X-Gouo-Price-Version`. Changed prices or capabilities return `409 image_price_changed`; refresh the catalog and confirm by submitting again. In product mode every retry asks the user to confirm the cost of the new request, showing the new price when it changed. Non-product API tokens may omit the version but still use a quote captured when the request starts.
- Quota is `ceil(CNY price × tier factor × quality factor / PaymentUSDRate × QuotaPerUnit)`. Conditional database updates reserve user/token balances in one transaction. Success settles the reservation, confirmed backend failure refunds it, and channel retries share one reservation. Logs preserve the public model, price, billing unit, version, and charged quota. The user center and CSV use the price snapshot; cumulative usage is consumed quota converted at the current rate.
- The Gouo product client splits n images into n single-image requests, and each successful request is charged separately (billed per successful image), up to 10 images at a time. For direct API calls, a request for n images within the model limit reserves n images and settles on the number the upstream actually returns; any shortfall is refunded proportionally, and the usage record keeps both the requested and delivered counts.
- Price synchronization and generic batch editing preserve enabled Gouo settings; change them in the single-model editor. Selling prices are independent of upstream costs, so operators must check actual upstream bills.

Image reservations create a durable ledger row in the same transaction. Upstream requests have a 15-minute deadline. At startup and every minute, the primary node refunds every request still unsettled after 20 minutes, including legacy review rows. Requests with an unknown upstream outcome are also refunded immediately and are not retried on another channel; the platform absorbs any upstream cost for them. Settlement/refund, balances, statistics, and logs commit atomically; repeated resolution does not repeat the balance change.

Results of settled requests are kept briefly so the browser can fetch them after a disconnect; a local browser save failure is not refunded. Users see charges and refunds in the point history under Account → Usage; administrators look up requests by ID in 光构运营 → 图片账务 (Image billing). Retrying creates a new paid request and does not recover the original result. Back up the database before upgrading. Historical interruptions without ledger rows require manual reconciliation against old logs.

## 5. Cloud library

Primary configuration:

```dotenv
GOUO_CLOUD_LIBRARY_ENABLED=true
GOUO_ASSET_DIR=/data/gouo-assets
GOUO_ASSET_USER_QUOTA_BYTES=2147483648
GOUO_ASSET_MAX_FILE_BYTES=26214400
GOUO_ASSET_MAX_TASK_FILES=32
```

The library switch, default per-user storage, and per-file limit can also be changed under 光构运营 → 光构设置 (Gouo settings) in the admin panel. Environment variables are only initial values: once an administrator saves them in the panel, the database values win. Changes apply immediately (up to one minute across instances). `GOUO_ASSET_DIR` and `GOUO_ASSET_MAX_TASK_FILES` remain environment-only.

Defaults mean:

- 2 GiB per user.
- 25 MiB per file.
- 32 assets attached to one task.
- SHA-256 deduplication within one user; authorization remains isolated between users.

Successful images are written to the library by the server when they are generated; the browser only submits task metadata, references, and masks, and no longer uploads thumbnails or streaming previews. Canvases and Agent conversations are stored as documents in the database (up to 4 MB each, at most 2000 linked images). Assets are read through authenticated endpoints. Never expose `GOUO_ASSET_DIR` as an Nginx static directory.

The storage quota and the 25 MiB per-file limit apply to user uploads such as references and masks. Paid generated images saved by the server are not limited by the quota (up to 64 MB each), so used storage can exceed the quota. Image results are also cached in `GOUO_ASSET_DIR/image-results` for 24 hours (4 GB total, 256 MB per result) so an interrupted request can recover its original result; include it in capacity and backup planning.

Deleted artworks, canvases, conversations, and collections go to the recycle bin, for 3 days by default (1–30 days, configurable in Gouo settings). They can be restored during that time and still count toward storage. After that, a cleanup job that runs hourly on the master node permanently deletes the records and any images no longer referenced. Cloud data of deleted accounts is removed on the same schedule. Images no longer referenced by any artwork or document (removed from a canvas or conversation, or uploaded but never used) are also cleaned up once they are older than the retention period, so they stop taking up storage. After shortening the retention, items already past the new period are deleted at the next cleanup; the panel asks for confirmation before saving.

Local-file storage is suitable for one backend instance. Multiple instances must mount the same shared filesystem or database records can point to files visible only on another instance. Gouo-specific object storage is not yet implemented.

## 6. Database, Redis, and backup

- SQLite is acceptable for local development.
- Use MySQL or PostgreSQL for a public production service.
- Multiple instances must share the database, Redis, signing secrets, and asset storage.
- Run exactly one master; set `NODE_TYPE=slave` on the others so scheduled jobs (charge recovery, recycle-bin purge) run once. Model price changes and Gouo model enable/disable reach other instances within one minute; requests made with the old price version in that window get "price updated" and succeed after a page refresh.
- Redis is a cache and coordination layer, not a database backup.
- Back up and restore the database and `GOUO_ASSET_DIR` as one point-in-time set.
- Keep encrypted backups of `SESSION_SECRET`, `USER_TOKEN_SECRET`, and the production environment file.

Restoring only the database leaves library records without images. Restoring only assets leaves files without ownership and task relationships.

## 7. Key routes

| Route | Purpose |
| --- | --- |
| `GET /api/status` | Backend status and client settings (registration and password sign-in switches, announcement, redemption instructions, purchase link, support contact, online top-up packages, balance reminder threshold, email and Turnstile settings) |
| `GET /api/user/self` | Current user, balance (`balance_cny`), and points conversion rate; legacy image_price_cny is not a model quote |
| `GET /api/gouo/models` | Models, prices, capabilities, output limits, and price versions available to the current image token |
| `POST /api/user/login` | Sign in |
| `POST /api/user/register` | Register |
| `GET /api/token/playground` | Current user's image relay token |
| `POST /api/user/topup` | Redeem credit code |
| `GET /api/user/payment` | Available payment methods |
| `POST /api/gouo/topup/order` | Create an online top-up order for a package or custom amount; returns a payment link or QR content |
| `GET /api/gouo/topup/orders` | The current user's recent top-up orders |
| `GET /api/log/self` | Current user's usage history |
| `GET /api/gouo/storage` | Cloud storage summary |
| `POST /api/gouo/assets` | Upload an account asset |
| `GET /api/gouo/tasks`, `GET /api/gouo/collections` | Cursor-paginated artworks and collections (`hidden=true` for the recycle bin) |
| `PUT /api/gouo/tasks/:clientTaskId` | Create or update a task |
| `PATCH /api/gouo/tasks/:clientTaskId/meta` | Submit metadata for an artwork the server already saved |
| `POST /api/gouo/tasks/:id/hide`, `/restore` | Move an artwork to the recycle bin or restore it |
| `PUT /api/gouo/collections/:id` | Create or update a collection (`/hide` and `/restore` as above) |
| `/api/gouo/canvases[/:id]`, `/api/gouo/conversations[/:id]`, `/api/gouo/skills[/:id]` | List, read, save, hide, and restore canvas, Agent conversation, and imported skill documents |
| `GET /api/gouo/image-charges` | Current user's image charge records |
| `GET /api/gouo/image-results` | Recover a paid image result by its original request ID |
| `GET /api/gouo/agent/models` | Agent models available to the current user |
| `GET/PUT /api/gouo/admin/settings` | Admins read and write Gouo client settings (announcement, default image model, redemption and top-up, support contact, balance reminder, and more) |
| `GET/PUT /api/gouo/admin/models` | Admins view and change Gouo model prices, capabilities, and availability |
| `GET /api/gouo/admin/image-charges`, `POST …/:id/resolve` | Admins review image billing and resolve pending requests |
| `GET /api/gouo/admin/storage[/users…]`, `PUT …/users/:id/quota` | Admins view storage usage, browse a user's works, and change user quotas |

Every user-data endpoint must enforce authentication and ownership on the server. Hiding a frontend control is not authorization.

## 8. Current boundaries

- The public frontend includes sign-in, registration, user center, online top-up, redemption codes, usage history, cloud library, canvas, and Agent.
- Billing is prepaid points, charged per image (images) and per token (Agent chat). There is no monthly subscription or flat-rate plan.
- Online top-up becomes a production feature only after a real payment gateway is configured and callback, duplicate-notification, failure, and reconciliation testing pass.
- The client calls image endpoints without streaming.
- `server/docs/` describes general upstream One Hub features and does not imply that the public Gouo UI exposes every one of them.
