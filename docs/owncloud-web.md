# Optional ownCloud Web frontend

Serve the [original ownCloud Web 12.3.6 release](https://github.com/owncloud/web/releases/tag/v12.3.6) at the Worker’s HTTPS origin. [Desktop Chromium on staging](ocis-probe-report.md#live-playwright-file-operations) verified Cloudflare Access login, OIDC renewal, file operations, previews, search and interrupted upload recovery against Google Drive. See the [supported Files profile](ocis-compatibility.md#owncloud-web-target).

- Wait for search suggestions before pressing Enter to avoid an [empty results page](ocis-probe-report.md#search-timing-on-the-reference-server).
- Download files individually. Folder and multi-file archive downloads are unavailable.
- Preferences opens, but the Worker cannot save language or email notification changes. Web still shows these controls. The Worker sends no email notifications.

## Enable Web

1. Configure [Cloudflare Access and OIDC](../README.md#optional-enabling-cloudflare-access-oauthoidc). Protect only `/oauth/authorize`. If you set `OIDC_CLIENTS`, include `owncloud-web` alongside the other clients you use. Leave `PUBLIC_ORIGIN` unset or set it to the exact HTTPS origin you will visit. The web app requires OIDC even when DAV also allows Basic authentication.
2. In [wrangler.jsonc](../wrangler.jsonc), uncomment the optional `build` and `assets` block. Commit the change to the branch Cloudflare deploys. For an independent staging or custom configuration, copy both settings from that file without the comment delimiters. Keep the target Worker name and routes unchanged.

### Deploy from GitHub

Connect the repository to [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/). Select the production branch and the repository root containing `wrangler.jsonc`. Match the Worker name to the `name` field in that file. Keep the runtime secrets on the Worker.

| Workers Builds setting | Value |
| --- | --- |
| Root directory | Repository root |
| Build command | Leave empty |
| Deploy command | Default `npx wrangler deploy` |

The deploy command runs Wrangler’s [custom build](https://developers.cloudflare.com/workers/wrangler/custom-builds/) before it collects static assets. A separate dashboard build command for Web would run preparation twice. Workers Builds and GitHub Actions read the Node.js version from [`.node-version`](../.node-version) and the pnpm version from [`package.json`](../package.json).

### Local deployment and preparation

Run `pnpm run build` for a local deployment dry run or `pnpm run deploy` to publish. For staging, follow the [isolated deployment and teardown instructions](../test/e2e/AGENTS.md#staging-worker-workflow).

When Web is enabled, the [preparation script](../scripts/prepare-owncloud-web.mjs) uses Node.js and tar to download the pinned release and verify its SHA-256 against the upstream release manifest before extraction. Download or verification failures stop deployment. A successful build replaces `dist/web/`. Keep this generated directory out of Git. The standalone `pnpm run web:prepare` command is available for local browser tests.

To disable hosting, comment out or remove both settings and redeploy. The default configuration skips the download and omits the asset binding.

This pinned standalone release uses the [AGPL-3.0 license](https://github.com/owncloud/web/blob/v12.3.6/LICENSE). Review the [corresponding source](https://github.com/owncloud/web/tree/v12.3.6) and [third-party notices](https://github.com/owncloud/web/releases/download/v12.3.6/third-party-licenses.tar.gz) before distribution.

## Routing and troubleshooting

- [Selective routing](https://developers.cloudflare.com/workers/static-assets/binding/#run_worker_first) sends matching assets under `/assets/`, `/fonts/`, `/icons/`, `/img/`, `/js/`, `/themes/` and the exact `/manifest.json` path directly to Cloudflare Static Assets. These files are public even before OIDC is configured. The Worker handles other routes, including HTML, configuration, API and DAV requests. Missing resources return 404. When upgrading from `run_worker_first: true`, use the array in [wrangler.jsonc](../wrangler.jsonc). The Worker no longer proxies the static directories.
- Binding `ASSETS` additionally reserves those static paths, `/f/`, `/config.json`, `/index.html`, both callback pages, `/robots.txt` and `/favicon.ico`. A conflicting `WEBDAV_PATH` such as `/js/chunks/` causes a 500 configuration error on requests that validate the mount. Direct static hits bypass this check. A separate path such as `/js-private/` is valid.
- `/` and `/index.html` serve the release entry point. `html_handling: "none"` preserves `/oidc-callback.html` and `/oidc-silent-redirect.html`. The Worker strips query parameters and credentials before fetching the HTML pages. The browser retains its callback URL. HTML and `/config.json` use `no-store`.
- `/config.json` contains only public same-origin settings for Files, Preview, PDF Viewer and Search (when `SYNC_INDEX` is bound). The Activities sidebar extension is disabled because the Worker has no activity feed. A 503 on Web routes indicates a missing or incompatible public Web client or a different canonical origin. An incomplete OIDC configuration can also fail Worker configuration validation with 500.
- [Permanent links](webdav-behavior.md#ocis-resource-paths-and-permanent-links) open the personal root, a folder or a file. The Worker redirects `/f/<id>` to the Web hash router. After sign-in, Web resolves the current path via `/dav/meta/<id>`. Knowing a link grants no access. Public sharing remains disabled.
- Signing out in Web ends its local session. Cloudflare Access has its own session and may sign you in again.
- [Run the browser probe](../test/e2e/AGENTS.md#local-owncloud-web) without live credentials to test a prepared bundle.
