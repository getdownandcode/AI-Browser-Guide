# Extension

Chrome Manifest V3 extension: React side panel, service worker, and content script (later tickets). Built with `esbuild` and type-checked with `tsc --noEmit`.

## Commands

```sh
cd extension
pnpm install
pnpm build        # bundles to extension/dist and runs tsc --noEmit
pnpm typecheck    # types only
pnpm test         # node:test pure logic tests
```

## Load unpacked

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/dist`.
3. Click the toolbar icon to open the side panel.

## Fixed extension key

`src/manifest.json` includes a public `"key"` so the extension keeps a stable ID (needed for `EXTENSION_ORIGIN` in `backend/.env`). The matching private key lives in `extension/key.pem`, which is gitignored (`*.pem`) — never commit or share it. To regenerate a keypair and print a new public key:

```sh
node scripts/generate-key.mjs
```
