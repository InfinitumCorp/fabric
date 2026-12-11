# Vendored: inf512-v1 reference implementation

- Source repo: https://github.com/InfinitumCorp/infinitum-crypto (branch feat/inf512-v1)
- Upstream commit SHA: `6d7b7751354059ee594cf3635e9cdf07780da371`

## What is here

| Path | Contents |
|---|---|
| `src/` | Upstream TypeScript sources, byte-identical to upstream |
| `js/`   | Compiled from those exact sources with TypeScript 5.9.3 (NodeNext, ES2022, DOM lib), byte-identical to upstream `dist/src/`; verified with diff against the upstream build of the same commit |
| `vectors/inf512-v1.json` / `vectors.json` | Cross-language known-answer vectors (the contract) |
| `README.upstream.md`, `SECURITY-ENCRYPTION.upstream.md` | Upstream docs, unmodified |

`package.json.upstream` documents the upstream package metadata (not installed as a package).

The code is unmodified. The frozen envelope lives in `src/format.ts`; do not edit it.
