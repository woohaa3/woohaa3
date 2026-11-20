# Runtime components

This dependency-free infrastructure package is shared by the desktop and web hosts for non-Agent managed runtime components (such as `model-renderer`), component configuration (`configPath`), and deployment install policy (`policy()`). Agent CLI provisioning (`codex` / `claude` / `dsh` / `opencode`) is handled natively by `woohaa3-cli pkg.*`.

Inspecting or resolving never downloads; an explicit install action starts preparation. Configure `WOOHAA3_RUNTIME_DATA_DIR`, `WOOHAA3_RUNTIME_DEFAULTS_FILE`, and `WOOHAA3_RUNTIME_LOCK_FILE` before calling the singleton accessor. Optional `WOOHAA3_RUNTIME_REGISTRY` and `WOOHAA3_RUNTIME_INSTALL=disabled` expose the deployment install policy (`policy()`).

The immutable App lock pins signed archive versions and protocols. Defaults contain `trustKeys` (Ed25519 public PEMs). User configuration can override CDN/selected executable paths and append explicit `additionalTrustKeys`, but cannot replace the defaults' trust roots. Catalog signatures cover the exact JSON bytes. Archives must be USTAR `.tar.gz` files with regular files and directories only; links/PAX records, Windows device/stream aliases and traversal are rejected. URLs stay within the configured CDN root; HTTP is supported only for local testing.

Activation occurs only after archive SHA-256 verification and extraction limits. The cache retains signed catalog bytes and checks its receipt against that catalog offline. Every resolution also verifies the entry's persisted SHA-256 and containment; inspection does not reread large binary contents.

Cross-process consumers acquire a lease by creating `.leases/<pid>-<uuid>.json` with `{ "pid": 123 }` inside the installation, then **revalidate the entry/ready record after creating the lease**. Do not recursively recreate a missing installation directory to acquire a lease. Release the file after the child has exited. When live external leases exist, removal first writes `.release-requested` and waits up to 1.5 seconds for idle native consumers to stop and release their leases. Busy consumers keep running and removal returns `COMPONENT_BUSY`, clearing the marker.

`ready.json` contains `schemaVersion`, absolute `entry`, `version`, and `kind`. Non-Node consumers must validate its locked version and entry containment; it is a cache coordination record, not a signed public manifest.

Run `node --test index.test.mjs` to verify downloads, signatures, corrupt/traversing archives, offline caches, cancellation, resume, local probes, policy, and leases.

桌面发行构建可用 `WOOHAA_RUNTIME_CDN_BASE_URL` 指定 runtime CDN 根地址；打包将 `<平台>/<实际App版本>/` 追加后写入随包 `runtime-downloads.json` 的 `cdn.baseUrl`，不修改源码中的默认下载配置或信任公钥。独立客户端的部署域名由构建环境提供。
