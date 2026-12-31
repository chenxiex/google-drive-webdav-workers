# Todo & 待决事项

基线：`dev`（已合入 PR #2–#10，包含路径路由、锁禁用、PROPPATCH、流式未知长度 PUT、SQLite Durable Object TUS 与 KV 移除、Drive v2 下载 ETag 校验）。

## 现有 WebDAV 待决项与已知缺口

- [x] **从同步索引枚举递归 `COPY` 的源子树**
  - 从同一索引快照读取可见后代、父子关系和复制属性，在创建暂存目录前检查 1,000 项上限。已部署的索引通过一次全量同步回填属性。

- [x] **WebDAV `If` 直接从索引获取目录 ETag**
  - 路径解析命中索引中的目录时，使用同一次解析返回的目录 generation 求值。文件继续读取实时 ETag，并按现有逻辑在请求内对同一路径去重。

- [x] **实现 WebDAV `If` 请求头的条件求值**
  - 复用现有资源解析和 ETag。支持带 URI 标签和不带标签的条件列表、`Not` 及列表的 AND / OR 求值。在鉴权后、执行业务操作前检查，条件为假时返回 `412 Precondition Failed`。当前没有可匹配的锁令牌或目录同步令牌。 [RFC 4918 §10.4](https://www.rfc-editor.org/rfc/rfc4918.html#section-10.4)
  - 在 TUS 会话创建阶段处理 `If`，区分请求 URI 与 `Upload-Metadata` 指定的上传目标。无标签条件按请求 URI 求值，带标签的条件按指定 URI 求值。

- [x] **补齐 HTTP 前置条件与条件读取**
  - 在适用的 WebDAV 写入方法中支持 `If-Match`、`If-None-Match` 和 `If-Unmodified-Since`。覆盖 `PUT` 的 `If-None-Match: *` 仅创建语义，以及 `DELETE`、`PROPPATCH`、`COPY`、`MOVE` 的版本检查。`COPY` / `MOVE` 的 HTTP 条件作用于源 URI，目标的覆盖策略由 `Overwrite` 控制。条件失败时在写入前返回 `412 Precondition Failed`。 [RFC 9110 §13](https://www.rfc-editor.org/rfc/rfc9110.html#section-13) · [RFC 4918 §10.6](https://www.rfc-editor.org/rfc/rfc4918.html#section-10.6)
  - 在普通文件 `GET` / `HEAD` 上支持 `If-None-Match` 和 `If-Modified-Since` 的 `304 Not Modified` 重验证，以及适用的 `412` 前置条件。在鉴权和常规请求检查后，按 RFC 顺序求值，再处理 `Range` / `If-Range`。复用现有文件 ETag 生成规则。 [RFC 9110 §13.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.2)

- [x] **支持 UTF-16 属性请求并校验 `MKCOL` 请求体**
  - `PROPFIND` / `PROPPATCH` 按 BOM 和 `Content-Type` 的 `charset` 识别 UTF-8、UTF-16LE 和 UTF-16BE。 [RFC 4918 §19](https://www.rfc-editor.org/rfc/rfc4918.html#section-19) · [RFC 7303 §3](https://www.rfc-editor.org/rfc/rfc7303.html#section-3)
  - 空请求体的 `MKCOL` 继续执行普通建目录流程。遇到不支持的非空请求体时返回 `415 Unsupported Media Type`，且不创建目录。 [RFC 4918 §9.3](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.3)

- [x] **将普通 DELETE 改为移入回收站（`6A`）**
  - 当前 `MOVE`/`COPY` 覆盖流程已改用回收站（`trashed: true`）并支持失败恢复，但普通 `DELETE` 仍直接调用 Drive 永久删除接口（`DELETE /drive/v3/files/{id}`）。
  - 将普通 `DELETE` 改为 `PATCH { trashed: true }`（不保留永久删除开关），统一覆盖与删除的回收站语义，并验证目录删除、权限要求与恢复语义。

- [x] **过滤隐藏 Google Workspace 原生文档与 Shortcut（`7A`）**
  - 在目录列举（`getObjects`）与路径解析（`getMetadata`）中过滤除文件夹外的所有 `application/vnd.google-apps.*` 项（含 Docs/Sheets/Slides 与 Shortcut），避免客户端下载报错或双向同步死循环。

- [x] **基于 Drive v3 Batch API 实现 RFC 4918 文件夹 COPY（`8B`）**
  - 支持 `Depth: 0`（浅复制空目录壳及属性）与 `Depth: infinity`/缺省（按层打包 `files.create` / `files.copy` 至 `POST /batch/drive/v3`，每批最多 100 个子请求，受安全规模/子请求预算保护，遇偶发 `429`/`5xx` 子项轻量重试 1–2 次）；先建暂存目录再覆盖发布。实现前需审计 `/batch/drive/v3` 并在 `MockDrive` 建模。
  - 统一单文件与文件夹 `COPY` 的暂存失败清理策略：在暂存复制阶段失败、旧目标移入回收站失败、或末步发布重命名遇确定性 `4xx`（非 `408`）拒绝并还原旧目标后，顺手将未发布的 `.webdav-copy-<UUID>` 移入回收站清理并返回单一明确错误码（仅末步重命名遇 `5xx`/`408`/断连等不确定失败时不自动清理或还原）。

- [x] **移除全站非 TUS `PATCH` 转发 `COPY` 的遗留路由（`9.1A`）**
  - 删除 [src/router.ts](src/router.ts) 中非 `tus_uploads/` 路径将 `PATCH` 改写为 `COPY` 的遗留代码，全站对非 TUS `PATCH` 统一返回 `405 Method Not Allowed`。

- [x] **全站移除 `ensureDir` 自动建父目录，统一按 RFC 4918 返回 `409`（`9.2B`）**
  - 移除 [src/webdav/handler.ts](src/webdav/handler.ts)、[src/webdav/upload.ts](src/webdav/upload.ts) 与 [src/tus/handler.ts](src/tus/handler.ts) 中 `MKCOL`、`PUT` 与 TUS `POST` 的 `ensureDir` 调用，父目录缺失或非文件夹时全站统一返回 `409 Conflict`（与 `MOVE`/`COPY` 一致，防止同步场景复活已删/改名父目录）；同步更新 [test/worker/dav-write.test.ts](test/worker/dav-write.test.ts) 中依赖自动建父目录的用例。

- [x] **统一路由并调整通用 WebDAV 默认路径为 `/webdav/`（`9.3`）**
  - 统一单轨路由语义：oCIS WebDAV 与发现路由（`/dav/spaces/<spaceId>/`、`/remote.php/webdav/`、`/remote.php/dav/files/<username>/`、`/status.php`、`/ocs/*`、`/graph/*`、`/.well-known/*`）常驻同一 Drive/WebDAV 处理器；OIDC `/oauth/*` 按是否配置 Cloudflare Access 自动启用（未配置时仅运行 HTTP Basic `USERS`）。
  - 将通用 WebDAV 默认 `WEBDAV_PATH` 从 `/dav/` 调整为 `/webdav/`（保留 `WEBDAV_PATH` 可配置），并对 `/` 或与 oCIS 保留前缀（`/dav/spaces/`、`/remote.php/`、`/ocs/`、`/graph/`、`/oauth/`、`/status.php`、`/.well-known/`）冲突的配置返回 `500` 配置错误；实现时同步更新 [README.md](README.md)、[.env.example](.env.example) 与 [docs/webdav-behavior.md](docs/webdav-behavior.md)。

- [x] **保留 WebDAV 自定义属性并精简 `src/webdav/property-xml.ts`（`10.1A`）**
  - 保留基于 Drive `appProperties`（`wdp00`–`wdp29`）的通用 XML dead properties 与 `DAV:displayname` tombstone，以满足 RFC 4918 `SHOULD` 兼容度；精简 [src/webdav/property-xml.ts](src/webdav/property-xml.ts) 中的过度正则/标签配对校验与读取已存 `wdp*` 时的重复 `parseXml`，去除 [src/webdav/properties.ts](src/webdav/properties.ts) 二次 `DOMParser` 解析并合并冗余属性测试。

- [x] **`oc:checksums` 只读动态计算且 `PROPPATCH` 静默忽略（`10.2A`）**
  - `PROPFIND` 中的 `{http://owncloud.org/ns}checksums` 始终基于 Google Drive 真实返回的 `md5Checksum` / `sha1Checksum` / `sha256Checksum` 动态拼装；对 `PROPPATCH` 写入 `oc:checksums`（如 `rclone` 与 `DAV:lastmodified` 同批发送）不落盘至 `appProperties`，直接作为空操作返回 `200`，避免污染摘要或因 `403`/`424` 阻断 `mtime` 更新。

- [x] **对齐已知长度大文件 PUT 的校验逻辑**
  - 目前仅未知长度流式 `PUT`（`putUnknownLength`）严格校验分块响应状态、308 `Range` 及最终完成状态；已知长度 `PUT` 路径存在四处缺陷：
    - 使用 `parseInt` 解析 `Content-Length`，非法或负值会绕过循环返回假成功 `201`/`204`（应严格校验非负安全整数并在非法时返回 `400`）；
    - 无尾斜杠路径覆盖已有目录（`metadata?.mimeType === FOLDER_MIME`）未提前返回 `405`/`409`；
    - `> 5 MiB` 分块路径未先检查初始化 `!initRes.ok` 透传上游状态码，把失败全折叠成 `500`；
    - 分块循环未校验 `308` `Range`、末块收 `308` 报假成功，且输入流提前 `done` 时会静默提交截断体。

- [x] **修复顶层异常捕获复用 `errorStatus()`**
  - [src/router.ts](src/router.ts) 顶层 `catch` 直接读取 `e.status || e.code || 500`，若异常带非 HTTP 数字或字符串的 `e.code` 会导致 `new Response` 再抛出 `RangeError`；应统一改用已定义的 `errorStatus(e)`。

- [x] **将下载与 ETag 从 Drive v2 迁移至统一的 Drive v3（`4A-1`）**
  - 已于 2026-11-24 实测验证 Drive v3：`headRevisionId` 在 `multipart`/`media`/`resumable` 终块 `200`/空创建/`files.get`/`files.list` 均立即可用（仅改 `appProperties` 时保持不变、覆写内容时变化）；`revisions/{headRevisionId}?alt=media` 支持 `200`/`Range 206`/越界 `416`/空文件 `200`，且在文件被覆写为 `rev2` 后仍可从旧 `rev1` 不可变读取 `206`。
  - 统一将 `GET`/`HEAD`/`PROPFIND` 文件 ETag 迁至 `"<id>-<headRevisionId>"`（无 `headRevisionId` 时回退 `version`），`GET` 优先走 `revisions/{headRevisionId}?alt=media`（只读共享 `403` 或版本淘汰 `404` 时回退 `files/{id}?alt=media`），`If-Range` 绕过内存缓存实时校验 `headRevisionId`；移除 Drive v2 依赖并同步更新 `MockDrive`。

- [x] **核验线上 Cloudflare 部署限制与凭据边界**
  - 在真实 Cloudflare 环境中核验单请求入口体上限与内存上限（区分 TUS 分块多请求与单次大 `PUT`）。
  - 部署前配置加密 secrets（`CLIENT_ID`、`CLIENT_SECRET`、`REFRESH_TOKEN`、`USERS`）；Workers KV 绑定已全面移除，元数据缓存仅存 isolate 内存，上传状态存 `TUS_UPLOADS` Durable Object。
  - 核实 OAuth 应用发布状态及 Refresh Token 长期有效性；留意所有 `USERS` 账号共用同一 Google OAuth 身份，固定 Space 展示同一 Google 账号的 Drive，Worker 配置不会缩窄令牌本身的权限范围。

## oCIS 兼容层实施计划

设计文档：[协议边界](docs/ocis-compatibility.md)。参考探测证据：[探测报告](docs/ocis-probe-report.md)；锁定源码合同与 fixtures：[客户端合同](docs/ocis-client-contracts.json)。

目标客户端包括 ownCloud Desktop 7.1.1（Linux/Windows）、ownCloud Android 5.0.0、ownCloud Web 12.3.6 原版 Files 应用和 rclone 1.76.0（兼容参照 Cyberduck CLI 9.6.0、ownCloud CLI 6.0.3）。Web 限一个个人空间，已通过同源部署、登录、文件操作、线上 OIDC 续期和退出探测。见 [Web 目标与验收边界](docs/ocis-compatibility.md#owncloud-web-target)。

- [x] **ownCloud Web 12.3.6 原版 Files 个人空间验收**（2026-12-29）
  - [x] 2026-12-24 使用原版发布包、Chromium 和本地 Worker 完成 OIDC 登录、个人空间发现与子目录浏览。补齐角色、分配和 Graph beta 查询。见[接入探测报告](docs/ocis-probe-report.md#owncloud-web-1236)。
  - [x] 已对照[原版 oCIS 8.2.3](docs/ocis-probe-report.md#graph-drive-discovery-across-versions) 统一 Graph v1.0 和 v1beta1 的空间字段及过滤逻辑。
  - [x] 实现 [永久链接与路径恢复](docs/ocis-probe-report.md#permanent-links-and-path-recovery)。使用 `SyncIndex` 解析 `/dav/meta/<id>`，原版 Web 已验证目录改名后恢复旧地址、文件和目录永久链接及图片预览刷新。
  - [x] 已通过 [Static Assets 同源部署验证](docs/ocis-probe-report.md#static-assets-on-staging)，覆盖 OIDC 回调、登录、`/f/<spaceId>` 直达、Google Drive 子目录浏览及 Web 退出。
  - [x] [桌面 Playwright 本地验收](docs/ocis-probe-report.md#playwright-files-acceptance)覆盖 Web 会话续期、建目录、普通及空文件上传下载、同名替换、改名、PNG 与 PDF 预览、搜索列表和 TUS 同页断网续传。已隐藏未实现的活动面板。
  - [x] [统一资源 ID 和寻址](docs/ocis-probe-report.md#composite-resource-ids)，支持按 ID 精确选择资源和从目录 ID 解析相对路径。原版 Web 的复制、剪切粘贴、删除、搜索结果打开和单个空间查询已通过本地 Playwright 验收。
  - [x] [检查 Files 的导航、菜单、侧栏及预览](docs/ocis-probe-report.md#files-capability-review)。显式返回空归档器列表，隐藏文件夹和多选打包下载。账户偏好页面读取正常，语言和邮件通知设置写入不在 Files 支持范围内。
  - [x] 2026-12-29 [桌面 Playwright 真实文件操作验收](docs/ocis-probe-report.md#live-playwright-file-operations)通过建目录、上传下载、同名替换、重命名、移动、复制、删除、搜索、认证预览和 TUS 同页断网续传。使用线上 Worker 和 Google Drive，已通过真实 Bearer 认证复测。
  - [x] 使用 [cloudflared 用户登录](test/e2e/AGENTS.md#live-owncloud-web) 验收线上 OIDC 令牌刷新。浏览器使用新令牌发起 PROPFIND 并收到 207。
  - [x] [原版 oCIS 8.2.3 对照复现](docs/ocis-probe-report.md#search-timing-on-the-reference-server) Web 快速提交搜索时的空列表。等候选结果出现后再回车可正常打开结果。

- [x] **OC-02：基于锁定源码与上游测试核定目标客户端协议合同与精确 fixtures**
  - 已完成 `owncloud/client@9525d7331115d04ab0dd7646db3d0c084c7a1599`（含 `OAIDrive.cpp`）的定向源码及上游单测 fixtures 审计，消除无 GUI 沙箱阻塞，结果固化至 [docs/ocis-client-contracts.json](docs/ocis-client-contracts.json)、[docs/ocis-compatibility.md](docs/ocis-compatibility.md) 与 [docs/ocis-probe-report.md](docs/ocis-probe-report.md)；真机运行时抓包与浏览器交互验证已并入 `OC-10` Staging 联调。
  - 核定关键边界：单实例 Worker 对 `/.well-known/webfinger` 返回 `404`（Desktop 直接回退单实例 OIDC 发现）；OIDC discovery 需省略 `registration_endpoint` 并采用 `RS256` 签发 `id_token`；`/oauth/token` 需含 `expires_in` 与含身份 claim 的 `id_token`；`status.php` 需非空 `version` + `productversion`；`capabilities` 保持 `core.webdav-root="webdav"` 与小写 `checksums`，显式关闭 `files_sharing.api_enabled`/`public.enabled` 并提供 `spaces.projects: false`；Graph `/me/drives` 需同步填充顶层 `eTag` 与 `root.eTag` 且 `root.webDavUrl` 用字面 `$` 且无尾斜杠；`PROPFIND` 需 `application/xml; charset=utf-8` 与 `oc:has-preview` `"1"`/`"0"`；TUS 宣告 `checksum` 扩展、`HEAD` 容忍省略 `Tus-Resumable`、带体 `POST`/`PATCH` 经 Web Crypto 校验 `Upload-Checksum`（`460`）、`PUT` 校验 `OC-Checksum`，TUS `POST` 忽略该头并校验 `Upload-Metadata` 中的 `checksum`，且 Desktop 原生将 `If-Match` `412` 映射为冲突。

- [x] **OC-03：实现 Cloudflare Access + 薄 OAuth/OIDC 适配器**
  - 实现 `/.well-known/webfinger` 单实例 `404`（保留 `/.well-known/` 前缀占用校验）、OIDC discovery（支持 `client_secret_basic`/`client_secret_post`/`none`，省略 `registration_endpoint`，`id_token_signing_alg_values_supported: ["RS256"]`）、`/oauth/authorize`（仅该路径受 Cloudflare Access 保护，Worker 校验 `Cf-Access-Jwt-Assertion` 与 `CF_ACCESS_AUD`/Access JWKS）、`/oauth/token`（返回 `expires_in` 与带 `preferred_username`/`email`/`sub` 的 `id_token`）、`/oauth/userinfo`、`/oauth/jwks`。
  - 支持 PKCE `S256`、短效一次性授权码及客户端/回调白名单绑定（Desktop 机密客户端 `127.0.0.1`/`localhost` 变端口）；Auth DO 保存 opaque `access_token` 与可撤销、可重复使用的 `refresh_token`。
  - 使用 Worker Secret 中的静态 `RS256` 非对称密钥（固定 `kid`）签发 `id_token`；在其余路径保留 `USERS` Basic Auth，并明确共享 Google 账号 Drive 的视图语义；`/oauth/*` 路由随 Cloudflare Access 配置（如 `CF_ACCESS_AUD`）存在而自动启用，未配置时仅运行 HTTP Basic `USERS` 模式。

- [x] **OC-04：实现引导发现、OCS 与单 personal Space**
  - 实现 `GET /status.php`（返回兼容版本档案与非空 `version` + `productversion`，禁重定向，非 `package.json` 版本）、`GET /ocs/{v1,v2}.php/cloud/{user,capabilities}`（含 `ocs.data.version`，同时支持 XML/JSON 与 v1 `meta.statuscode=100` / v2 `200` 及 `Ocs-Api-Version: 1`）、未认证 `/remote.php/webdav/` 返回 401 Bearer 质询、认证后 `OPTIONS /remote.php/webdav`、`HEAD /remote.php/dav/files/<user>/Personal/`（保留 404 回退到发现接口）、`GET /graph/v1.0/me/drives`（同时填充顶层 `eTag` 与 `root.eTag`、`drive.id === root.id`、`root.webDavUrl` 字面 `$` 且无尾斜杠）。
  - 在 `files.tus_support` 中公告用户选定默认值 `max_chunk_size: 10485760`（10 MiB），在 `core.pollinterval` 中公告 `30000`（毫秒，30 秒，`#12`），`core.webdav-root` 设为 `"webdav"`，在 `checksums` 中公告小写 `supportedTypes: ["sha1","md5","sha256"]` 与 `preferredUploadType: "sha1"`，显式设置 `files_sharing.api_enabled=false`、`files_sharing.public.enabled=false`、`files_sharing.user.profile_picture=false`、`spaces.version="1.0.0"`、`spaces.projects=false`，省略 `notifications`/锁/团队 Space 等未实现能力。
  - Space 视图按 `15A` 如实表达固定 `gdrive$root` Space（鉴权主体、OAuth token 与 TUS 会话按用户隔离，底层共享同一 Google 账号）：Graph `/me/drives` 中 `owner` 省略或如实填当前登录主体，`quota` 使用 `BigInt` 精确透传 Drive `storageQuota` 整数（无有限上限或字段不全时省略，不伪造 `0`）。

- [x] **OC-05：实现轻量目录/文件索引 DO 与 Drive `changes.list` 局部冒泡**
  - 先审计 Drive `changes.list` / `getStartPageToken` 并扩展 `MockDrive`（Google changes token 官方不失效，需覆盖游标丢失/无效重初始化、分页与权限失效恢复）。
  - 在 SQLite DO 维护账号可见范围的轻量文件树与游标 `pageToken`（DO 内存保留热 `root.eTag` 与节流时间戳）；初始化先取变更游标，再按集合分页枚举 `files.list` 并保留真实父子关系。索引固定使用 `sync` DO，普通路径从 My Drive 根解析；精确 ID 通过实时 Drive 元数据访问，允许无父项，目录内容和 generation 继续依赖索引。变更沿旧、新祖先链更新 `etag_gen`。根元数据随快照发布，目录解析可同时返回子项，搜索一次批量返回路径与 generation。
  - 将 isolate 元数据缓存键绑定至父目录 `etag_gen`。目录列表使用同一索引快照确定成员和目录 ETag，并向 Drive 分页读取详细属性。

- [x] **OC-06：在现有 DO TUS 基础上补齐 oCIS 上传需求**
  - 将 `TusUpload` DO 从当前 `1 MiB` 整块 `pending` 落盘重构为 `5A`（单次发往 Google 上限 `10 MiB` 的 256 KiB 整倍数，SQLite 仅存 `< 256 KiB` `tail` 与 `inflight` 恢复标记，崩溃时通过 `bytes */<total>` 对齐 Drive 真实偏移）。
  - 补齐 `creation-with-upload`（POST 带首块）、`filename` 路径解析（basename 或 Desktop 相对路径）、浮点 `mtime` / `X-OC-Mtime` 协调、按 `14A` 宽松解析 `Upload-Metadata`（核心字段严格校验；容忍尾逗号与 Cyberduck 9.6.0 明文 `filetype`，非法 `filetype` 回退 `application/octet-stream`，忽略未使用未知 key）、独立于公告块大小的请求上限；TUS `OPTIONS`/响应宣告 `Tus-Extension: creation,creation-with-upload,checksum` 与 `Tus-Checksum-Algorithm: sha1,md5,sha256`（仍不宣告 `termination`/`expiration`），`HEAD` 容忍省略 `Tus-Resumable`（Desktop 续传行为），并在带体 `POST`/`PATCH` 落盘/发往 Drive 前用原生 Web Crypto 校验分块 `Upload-Checksum`（不匹配返回 `460`）。
  - 利用 Google Drive 最终提交返回的原生摘要字段校验 TUS `Upload-Metadata` 中声明的 whole-file `checksum` 及普通 `PUT` 的 `OC-Checksum` 头；TUS `POST` 忽略 `OC-Checksum`，与 oCIS 8.2.3 一致并兼容 rclone 1.76.0 的直接覆盖；已于 2026-11-24 实测 `resumable` 终块 `200` 与 `multipart`/`media`/0 字节截断均立刻返回匹配的 `md5Checksum`/`sha1Checksum`/`sha256Checksum`；仅元数据创建空文件 `POST /drive/v3/files` 只返回 `md5Checksum`，故 0 字节上传直接在 Worker 侧比对空字节摘要常量；不匹配时新建文件移入回收站并返回 `400`/`460`、覆盖文件返回 `400`/`460` 并由 Drive Revisions 兜底；处理条件覆盖（`If-Match` 失配按标准返回 `412 Precondition Failed`，`#11`，不照搬 oCIS 8.2.3 的 `409`），并在完成响应返回实际 `ETag`/`OC-FileID`/`OC-Perm`；上传完成后立即清理 DO 状态与闹钟（`deleteAll()` + `deleteAlarm()`，`13B`），后续 `HEAD`/`PATCH` 返回 `404`（与 TUS 规范及 oCIS 8.2.3 一致），0 字节 `POST` 免建 DO，24h 闹钟仅清理未完成孤儿会话。
  - 通过实际 Worker 兼容层验证 `10,000,000` 字节 POST（余 `38,528` mod 256 KiB）及 10 MiB / 不规则 / 变块续传的跨块对齐与尾块持久恢复。
  - 已于 2026-11-28 补测真实 Google Drive resumable 恢复与边界契约（确认已完成会话重复 `bytes */<total>` 与末块重放均稳定返回 `200` 及完整 `UPLOAD_RESULT_FIELDS`、offset 跳块返回 `503` 且不毒化会话、未知 `upload_id` 返回 `404`、`bytes */<错误总长>` 返回 `308` 不毒化、空建/续传/`multipart` 均剥离 MIME 参数、`PATCH ?uploadType=resumable` 覆盖对非 `application/octet-stream` 更新 `mimeType`、以及 `PATCH ?uploadType=media` 后接 `modifiedTime` 更新保留 `headRevisionId` 与三项摘要），并已同步对齐 `MockDrive` 与 [mock-drive.md](test/support/mock-drive.md)。

- [x] **OC-07：按矩阵验收统一路由与 DAV 语义**
  - 实现并验收统一路由（`9.3`）：通用 WebDAV 默认 `/webdav/`（校验 `WEBDAV_PATH` 不与 `/` 或 oCIS 保留前缀冲突）、常驻 `/dav/spaces/<spaceId>/...`、`/remote.php/webdav/...`、`/remote.php/dav/files/<username>/...`，单次段解码、`$`/`%24` 等价、全站缺父统一返回 409（`9.2B`）、全站非 TUS `PATCH` 统一返回 405（`9.1A`）。
  - 验收 `4A-1` 统一 v3 ETag（`GET`/`HEAD`/`PROPFIND` 共用 `headRevisionId`、`revisions/{headRevisionId}?alt=media` 不可变读取与实时 `If-Range`）、`PROPFIND` `Content-Type: application/xml; charset=utf-8`、`Prefer: return=minimal`、`oc:*` 属性（含 `10.2A` `oc:checksums` 真实摘要动态计算与 `PROPPATCH` 静默忽略、非空 `oc:permissions`、`oc:has-preview` `"1"`/`"0"`）、`7A` 原生文档过滤；验收 `PUT`/`TUS` `If-Match` 失配返回 `412`（`#11`）、`PUT` `OC-Checksum` 校验（`400`）及 `8B` 文件夹 COPY（`Depth: 0` / `infinity` 与预算上限）。

- [x] **OC-08：实现预览代理**
  - 已于 2026-11-28 实测 Google Drive `thumbnailLink`（确认实盘返回 `https://lh3.googleusercontent.com/drive-storage/...=s220` 直出 `200 image/png` 且带/不带 Bearer 均可访问、未知 `/drive-storage/` 路径返回 `400 text/html`、覆写内容会推进 `thumbnailVersion` 并轮换链接、文本文件异步生成缩略图而二进制文件/文件夹无缩略图），并已将契约建模至 `MockDrive` 与 [mock-drive.md](test/support/mock-drive.md)。
  - 支持认证 DAV GET `?preview=1` 及 `x/y/c` 参数校验（`x`/`y` 为 `1..4096`、`c` 最长 512 且非空失配时绕过 30s 叶子缓存）与一致的 `oc:has-preview` 属性（仅对可见文件的有效 `https://` `thumbnailLink` 返回 `"1"`，否则 `"0"`）。
  - 由 Worker 无状态流式代理请求 Drive `thumbnailLink`（当前不附带 Google 访问令牌（实测预签名链接免鉴权）、最多跟随 2 跳受信任 Google HTTPS 重定向、前置 `If-None-Match` `304` 短路、校验非 SVG `image/*` 并直接流式透传且不做 Worker 内存缓冲/上限与自动重试、不回退原文件字节、不向客户端暴露 Google URL），复用现有 30s 元数据缓存并返回客户端缓存头（`Cache-Control: private, max-age=300`、`ETag`、`Vary: Authorization`），按语义映射 `404`/`429`/`502`。

- [x] **OC-09：全生命周期故障恢复测试（mock 对齐后）**
  - [运行时重启测试](test/unit/tus-runtime-restart.test.ts) 在 tail 与 inflight 标记写入后、Drive 接收数据前中止 Miniflare Worker/DO，复用 SQLite 存储重启并通过 `HEAD` 恢复续传。
  - [Worker 故障测试](test/worker/tus.test.ts) 覆盖 Drive 已接收数据或已提交文件后响应丢失、客户端确认丢失、offset 冲突、部分确认及限流。验证 `HEAD` 与 Drive `Range` 恢复到正确偏移、按不同块大小续传、已确认字节不重发，并通过 DAV 下载校验 SHA-256。Drive 已提交但响应体中断时，保留会话供 `HEAD` 重新获取提交结果。

- [ ] **OC-10：多端实机同步与真实部署验收**
  - [x] **ownCloud Android 5.0.0 个人空间已验收支持**（2026-12-24，PFVM10，Android 12）。已实测浏览器登录、目录刷新、建目录、下载、应用内上传、图片预览、重命名、复制和删除。见[支持范围与已知限制](docs/ocis-compatibility.md#owncloud-android-support)、[实机报告](docs/ocis-probe-report.md#owncloud-android-500-on-android-12-2026-12-18)和[真机 E2E](test/e2e/AGENTS.md#live-owncloud-android)。
  - [x] OCS v1/v2 已补齐 `files_sharing.search_min_length: 3`，分享 API 和公开链接保持关闭。Android 真机 E2E 已通过系统分享入口选择个人空间子目录、上传文本并经 WebDAV 回读核对。见[对照记录](docs/probes/2026-12-22/android/README.md)。
  - [x] 已在官方 oCIS 8.2.4 上复现 Android 同步期间首次打开文本停在详情或空目录的问题，文件长度变化时也可触发。跟踪 [owncloud/android#4761](https://github.com/owncloud/android/issues/4761)。
  - [x] 已核对 Android 5.0.0 的[上传路径](docs/probes/2026-12-22/android/README.md#upload-protocol)。客户端未实现 TUS。已支持[顺序 Chunking NG](docs/webdav-behavior.md#owncloud-chunking-ng)，超过 10,240,000 字节的文件可分块上传。覆盖时旧文件进入回收站，替换文件使用新的 Drive ID。已验收 Android 真机 105 MiB 新建和 HTTP 12 MiB 覆盖。
  - [x] 2026-12-23 用 `LIVE_CHUNKING_MB=105` 通过 [Chunking NG 覆盖 E2E](test/e2e/live-deployment.e2e.test.ts)。真实 Drive 上用 105 MiB 文件覆盖 1 KiB 原文件，`MOVE` 约 4.16 秒返回 `204`，文件 ID 已变更，下载大小、SHA-256 和修改时间均匹配。
  - [x] [Android 5.0.0 补测](docs/probes/2026-12-23/android/README.md)确认访问令牌过期后可自动刷新。48 MiB 上传中断后客户端提示失败，恢复网络并手动重试，从第 0 块重新上传，下载 SHA-256 一致。
  - [x] 已补测相机目录的照片和视频自动上传。PFVM10 默认后台限制下观察到进程冻结、上传延迟及客户端误报失败。允许完全后台行为后，JPEG 和 MP4 均在后台传完，下载校验和客户端任务状态一致。见[可选真机 E2E](test/e2e/AGENTS.md#background-camera-uploads)。
  - 通过 Staging Worker + `wrangler tail`/脱敏日志完成 Linux/Windows Desktop 7.1.1 双向同步（含单实例 WebFinger `404` 回退、实际 OAuth 回环、轮询节奏与 VFS），保留 rclone 回归。
  - 在真实部署的 Cloudflare 环境中实测超过单次入口上限的大文件上传及 DO 请求/存储成本。

- [ ] **OC-11：固化兼容矩阵与上线文档**
  - 记录支持客户端版本矩阵、资源/费用边界与迁移说明，全部门槛通过后再将设计文档状态更新为已支持。

### 后续协议功能

- [ ] **提供 oCIS 个人空间回收站接口**
  - 为 `/dav/spaces/trash-bin/<spaceId>/` 提供 `PROPFIND` 列表，以及对单项的 `MOVE` 恢复和 `DELETE` 永久删除。列表和单项操作需按当前 Google 凭据实时核验已删除项的可见性和操作权限。恢复时另行校验 `Destination` 和 `Overwrite`，并更新同步索引和缓存。 [访问校验设计](docs/ocis-compatibility.md#access-checks-for-planned-endpoints) · [oCIS 回收站实现](https://github.com/owncloud/reva/blob/1f913eb5c1b8/internal/http/services/owncloud/ocdav/trashbin.go) · [Drive 回收站 API](https://developers.google.com/workspace/drive/api/guides/delete)
  - 使用 Drive 返回的 `trashedTime`。缺少真实删除时间时省略删除时间属性，显式请求时对相应属性返回 `404` propstat，并遵循现有 `Prefer: return=minimal` 行为。2026-12-01 在普通 My Drive 实测，文件放入回收站后，`files.get` 和 `files.list` 均省略 `trashedTime`，`modifiedTime` 与原父目录保持不变。目录移入回收站后也未返回 `trashedTime`，其子文件随后可见为 `trashed: true, explicitlyTrashed: false`。
  - 第一版只提供单项永久删除，清空回收站另行评估。只有接口明确覆盖整个 Drive 回收站时才可用 `files.emptyTrash`。清空语义需明确是否覆盖共享和无父项；分页枚举删除可复用现有 Drive Batch，逐项处理成功和失败。 [Drive 批处理](https://developers.google.com/workspace/drive/api/guides/performance#batch_requests)

- [ ] **提供 oCIS 历史版本列表、下载与同步恢复**
  - 对 `/dav/meta/<fileId>/v/` 提供 `PROPFIND` 列表，版本项支持 `GET` / `HEAD` 下载与查询，以及 `COPY` 恢复。按 ID 操作时实时核验当前文件的 Drive 可见性及操作权限，仅使用 Drive 仍保留且当前凭据可访问的版本。指定旧版不可读时返回明确错误。 [访问校验设计](docs/ocis-compatibility.md#access-checks-for-planned-endpoints) · [oCIS 版本接口](https://github.com/owncloud/reva/blob/1f913eb5c1b8/internal/http/services/owncloud/ocdav/versions.go) · [Drive 版本管理](https://developers.google.com/workspace/drive/api/guides/manage-revisions)
  - 在同一个 Worker 请求内，将指定 revision 的内容流式接入 Drive 可续传上传，写回原文件 ID，Drive 确认提交后返回 `204` 并更新缓存和同步索引。已知旧版本长度时，优先验证通过 `FixedLengthStream` 向可续传会话发送一次完整内容的 `PUT`。如需分块，根据实际出站传输与重试成本选择块大小。根据部署实测的吞吐、请求耗时和子请求预算确定第一版上限，在发起写入前拒绝超出预算的恢复。 [Drive 可续传上传](https://developers.google.com/workspace/drive/api/guides/manage-uploads#upload_the_content) · [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)

- [x] **用 Google Drive 查询适配 oCIS 文件搜索**
  - 将 `REPORT` 的 `oc:search-files` 常见查询映射到 Drive v3 `files.list(q=...)`。搜索框的简单词或短语用文件名前缀与 Drive 全文词或短语查询近似匹配，支持可直接映射的 MIME 类型和修改时间筛选。以 Drive 的匹配结果为准，接受与 oCIS 任意文件名子串、排序及结果集的差异。 [oCIS 搜索接口](https://github.com/owncloud/ocis/blob/v8.2.3/services/webdav/pkg/service/v0/search.go) · [Drive 查询语义](https://developers.google.com/workspace/drive/api/guides/ref-search-terms)
  - 直接复用 Drive 候选页的元数据和 capabilities，跨页去重后一次交给 `SyncIndex`。DO 在同一批次复用共同祖先，返回路径与目录 generation。无普通路径的结果使用 `~p-<parentId>` 或 `~i-<fileId>/<name>`，空结果跳过索引调用。 [实现行为](docs/webdav-behavior.md#ocis-file-search)
