# Changelog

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
