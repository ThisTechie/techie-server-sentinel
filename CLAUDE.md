# Techie Server Sentinel

Watches one home server and tells its Operator, through a Dashboard on the tailnet, a
Discord bot and an Android app. Start with [`README.md`](README.md) for the layout and
setup, [`CONTEXT.md`](CONTEXT.md) for what each word means, [`docs/spec.md`](docs/spec.md)
for what it does, and [`docs/adr/`](docs/adr/) for why.

**This repository is public.** Never commit real host names, tailnet names, addresses,
e-mails, tokens, or anything from `.env` or `data/`. Examples use `example.com`,
`your-host` and `host.example.ts.net`.

## Commands

```sh
(cd server && npm ci && npm run build)   # tsc to server/dist, which the service runs
(cd server && npm test)                  # compiles to dist-test, safe while the service runs
(cd web && npm run build && npm run lint)
systemctl --user restart techie-server-sentinel
```

Don't use `npm run dev` or build into `server/dist` on the Host without meaning to touch the
running service. Changing only `server/` needs no web build.

Two test files can't pass on Windows: `http.test.ts` needs Unix sockets and `/proc`, and
"movie: from request to Ready Notice" needs symbolic links. Everything else should.

## Rules that are easy to break

- **It observes.** What it may do to the outside is only what an ADR allows: decide
  Requests (0006), schedule Backups (0007), wake the Home PC (0009). Another needs an ADR.
- **The Dashboard is never published.** It has no login of its own; it trusts the identity
  that `tailscale serve` adds, on a Unix socket (0004, 0008).
- **`server/src/gate.ts` imports only Node's own modules.** It is copied alone to a root-owned
  folder and runs as another user. After changing it or the Gate's units in `deploy/`, the
  Operator has to run `sudo deploy/install-gate.sh` again; say so.
- **Sentinel does not trust the Gate.** `remote.ts` checks every signature again. `ACTIONS`
  there is all that a phone can do from the internet; settings, Backups and pairing stay
  out of it (0011).
- **`view()` in `remote.ts` is chosen field by field**, so that the internet side says no more
  than the app shows.
- **The runtime dependencies are `discord.js` alone** on the server. Prefer Node's own modules.
- **A download is streamed with `stream()` in `http.ts`**, not `.pipe()`, which leaves the file
  open when the other side goes away.
- Use the words in `CONTEXT.md`, in code and on screen, and none it says to avoid.
- Keep `docs/spec.md` true in the same commit. A decision that is hard to undo gets an ADR.

## The Android app

Techie MSA (`ThisTechie/techie-msa`, private) reads these, so a change here can break it:

| Here | What the app relies on |
|---|---|
| `Snapshot` in `types.ts` | `GET /api/state` |
| `view()` and `ACTIONS` in `remote.ts` | The same, and the actions, through the Gate |
| The request format in `gate.ts` | Signed by the app |
| `seal()` in `phone.ts` | Opened by the app |
| `appRelease.ts`, `GET /api/app/apk` | App updates. Its `tools/publish.ps1` writes `data/app/` |

The phone and the Host are updated at different times. Add fields rather than rename them,
and keep answering an older app. The app's `docs/SERVER.md` is the other half of this.

## Commits

Sentences that say what changed, with no prefixes, and a body when the why isn't plain.
Work on a branch; the Operator merges to `main` through a pull request.
