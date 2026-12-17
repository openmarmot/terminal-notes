# Vendored third-party code

Nothing is loaded from a CDN at runtime. The files below are byte-for-byte copies of members of the official npm release tarballs (the published build of [xterm.js](https://github.com/xtermjs/xterm.js)). Source maps are not shipped; the bundles still contain a `sourceMappingURL` comment, so a browser may request that map from this same origin and get a 404. It does not fetch a third-party host.

## @xterm/xterm 6.0.0

- Upstream: https://github.com/xtermjs/xterm.js
- Release tarball: https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz
- Tarball SHA-256: `908e66e04af6c8dc6b00dd3b54de088e2e81e5ed866284fd6c2fb3c2d1c7a3f6`
- Git commit: `f447274f430fd22513f6adbf9862d19524471c04`
- License: MIT (`public/vendor/xterm/LICENSE`)

| File | Taken from | SHA-256 |
| --- | --- | --- |
| `public/vendor/xterm/xterm.mjs` | `package/lib/xterm.mjs` | `b336ec65a086c056d4804b3d4c2347da5663d3f23c3f25be866467bd8857ad59` |
| `public/vendor/xterm/xterm.css` | `package/css/xterm.css` | `854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6` |
| `public/vendor/xterm/LICENSE` | `package/LICENSE` | `b569f629d00f2626a8100df2a1798210535621e42164dfd426a6fe5aac7b0ccd` |

## @xterm/addon-fit 0.11.0

- Release tarball: https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz
- Tarball SHA-256: `26003b4517a132b64e4ff228fd88a5fda3fff5e606c76093f6dcff772e9ecec0`
- Git commit: `f447274f430fd22513f6adbf9862d19524471c04`
- License: MIT (`public/vendor/xterm-addon-fit/LICENSE`)

| File | Taken from | SHA-256 |
| --- | --- | --- |
| `public/vendor/xterm-addon-fit/addon-fit.mjs` | `package/lib/addon-fit.mjs` | `2d87e1bddc73be9111de8beee5370c3bb7aac9c94e18e6f245f02ca741ef1769` |
| `public/vendor/xterm-addon-fit/LICENSE` | `package/LICENSE` | `e256f01188af527e4d06d21d06fbf785ae9c50d4b328bf03cbe0ba7f0aa4228f` |

The fit addon’s ESM build is self-contained. Its `@xterm/xterm` import is type-only and is not present in the shipped file, so the page loads it from this origin with no import map.
