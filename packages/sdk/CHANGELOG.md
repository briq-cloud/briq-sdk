# Changelog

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
