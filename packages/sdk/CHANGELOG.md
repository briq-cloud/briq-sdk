# Changelog

## 0.5.1

### Fixed

- The API answers a list of briqs 500 at a time. `list()` without `limit` or `cursor` now follows the cursor and still answers every briq, with a `costLine` that covers all of them. With either one it is one page, as before. 0.5.0 and earlier answer only the newest 500 here, with `nextCursor` set. The CLI 0.3.1 has the same behaviour for `briq list` and for a briq named instead of its id.

## 0.5.0

### Added

- `mintKey` and `rotateKey` on the client, next to `revokeKey`: mint a key scoped to one sandbox (with an optional policy), rotate it, and revoke it with a team key.

## 0.4.3

### Changed

- Regional execution access is opt-in. The default `execution.access` is now `'central'`: the client never calls `/access`, and every command goes through the API. Set `execution.access` to `'lazy'` (the 0.4.2 default), `'background'` or `'inline'`, or `BRIQ_SDK_ACCESS` to the same values, to send commands directly to the regional origin. The option wins over the variable. An unknown value of the variable means `'central'`.
- Measured in production from a US East Coast client, with one briq at a time, regional commands took 112 ms at p50 against 243 ms through the API. With 10 briqs at once, they took 854 ms per command against 247 ms at p50, and 16.5 s for 30 commands against 7.6 s (2.2 times slower). Briqs outside us-east have no regional route.
- The local stdio MCP server (`@briq/mcp`) builds its client on the SDK default, so every `briq_exec` call goes through the API. Set `BRIQ_SDK_ACCESS=lazy` or `background` in the server's environment to opt in.

## 0.4.2

### Changed

- Regional execution access is now fetched lazily. `execution.access` has a new default, `'lazy'`: nothing is fetched when a briq is created or starts running, the first two commands of a briq go through the API, and the fetch starts, in the background, when the second one is sent. A briq that runs one command never calls `/access`, and the third command can go to the regional origin. 0.4.0 and 0.4.1 fetched as soon as the briq ran; in production bursts of 50 one-command briqs that fetch was never used (0 of 200 briqs) and cost 22–32 refused or failed grants per burst. `destroy` still cancels the fetch and forgets the briq's count of commands.
- The local stdio MCP server (`@briq/mcp`) builds its client on the SDK default, so the first two `briq_exec` calls on a briq now go through the API and regional routing starts at the third. Set `BRIQ_SDK_ACCESS=background` in the server's environment for the 0.4.x timing.
- `'background'` keeps its 0.4.x behaviour (fetch as soon as the briq runs) and is selected with the option or `BRIQ_SDK_ACCESS=background`. `'inline'` is unchanged. An unknown value of the variable falls back to `'lazy'`.

## 0.4.1

### Fixed

- `destroy` aborts a briq's access fetch in flight, and a fetch it cancelled is no longer tried again after a 429 or 503. Under a burst of short-lived briqs, 0.4.0 sent those retries to briqs already being destroyed.

## 0.4.0

### Changed

- A create no longer waits for regional execution access. `run` and the sandbox layer's `create` ask for none. Once the briq is running, the client fetches its access in the background, at most 8 calls at a time in the process, in order. A command sent before the access has arrived goes through the API and never waits for it; later commands go to the regional origin.
- A new briq's first commands may therefore go through the API, which for a client far from the API's region is slower than the regional origin. A short burst of commands may end before the access arrives, and then it goes unused.
- `destroy` drops a briq's stored access and cancels its queued fetch.
- A Node process stays alive until the queued fetches have finished, at most 8 at a time. Access lives at most about a minute, so a briq that receives one command a minute or less often runs all of them through the API.

### Added

- `execution.access`, `'background'` (default) or `'inline'`, and the environment variable `BRIQ_SDK_ACCESS`. The option wins over the variable; an unknown value of the variable is ignored.

### Deprecated

- `'inline'` access, which asks for the access in the create request as 0.3.0 did, makes the create wait for it. It will be removed in a later release.

## 0.3.0

### Fixed

- A command that a regional gateway refuses with 401 or 403 before running it now runs once through the API. It used to fail with `outcome_unknown`.

### Added

- Volumes: `briq.volumes` lists, reads, updates and deletes your volumes (`TeamVolume`, `TeamVolumeUpdate`).
- `briq.sandboxStatus(id)`.
- `destroy(id, { publish: false })` destroys a briq without publishing its volume.
- `list` filters by `name`, `state` and `labels`, and pages with `limit`, `cursor` and `nextCursor`.
- `BriqApiError.retryAfterSeconds`, from the API's `Retry-After`.
- Briq specs take `ttl` and `restart`, and briqs report their placement and crash loops.

### Type changes

- A briq's `stoppedReason` has two new values, `blocked` and `abuse_suspended`. An exhaustive `switch` on it that ends in a `never` check needs cases for them.
