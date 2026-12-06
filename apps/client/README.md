# NomNomCam W0 client

This Expo Router project exports a browser-only SPA for W0. The Today, Add Meal,
and History pages are shells; the guest sample illustrates a correction without
calling an API or changing the diary. It bundles the versioned example in
`../../contracts/examples/` and does its illustration math locally. A real diary
will use authoritative server totals.

## Build and verify

From `apps/client`, with Node **24.23.0** and its bundled npm **11.21.3**:

```sh
npm ci
npm run typegen:check
npm run typecheck
npm run export:web
CHROMIUM_PATH=/path/to/chromium npm run test:web
```

The browser check serves the actual export on loopback at its base path. It
checks keyboard focus, navigation and refreshes, the rice-only correction and
reset, and the absence of API requests. If Chromium isn't installed, run
`PLAYWRIGHT_BROWSERS_PATH="$PWD/.browser-cache" npm exec -- playwright-core install chromium --only-shell`
and then `npm run test:web`.

To test an already-running image, set `W0_URL` to its full mounted URL, such as
`http://127.0.0.1:8080/nomnomcam`, and run `npm run test:web`. This mode needs
no local export. Set `W0_BROWSER` or `CHROMIUM_PATH` to use an installed Chromium.

Run `npm run typegen` to regenerate the checked-in TypeScript API types after
editing `../../contracts/openapi.v1.json`.

## Hosting contract

`npm run export:web` writes `dist/index.html`, Expo's assets, and
`dist/build-base.json` (`{"baseUrl":"/nomnomcam"}` by default). Serve the assets
from the build's base path and serve `index.html` for the Today, Add Meal,
History, and guest sample SPA routes. No Expo server or SSR runs in production.

Set `BASE_URL=/` to build for an origin root, or set a path such as
`BASE_URL=/preview/nutrition`. Each segment allows only ASCII letters, digits,
hyphens, and underscores. A single trailing slash is removed from non-root
paths. Build and host with the same base path; it cannot change at runtime.
Use that same `BASE_URL` when running the browser check on a non-default build.
