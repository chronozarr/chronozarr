# chronozarr 0.6.0

Python and npm **0.6.0** share this release.
See the [installation guide](quickstart.md) and [npm viewer guide](viewer-distribution.md) for matching packages.

This release adds immutable snapshot indexes for native and overview pixel histories. It removes in-place v0.2 store migration and drops example-only dependencies from PyPI extras. Existing v0.3 and v0.4 stores remain compatible.

## Exact pixel histories

- `chronozarr prepare-history` writes an immutable generation with `store.zarr` and a byte-range `history` index (`exact-pixel-history-v1`). Level-0 arrays use Zarr v3 shards with 32 by 32 Zstd chunks. Plain Zarr and xarray read `store.zarr` directly, and the index stores no second copy of the raster values.
- The npm package exports `readPixelHistory` from `chronozarr/history` for native single-pixel time series. Cross-origin range reads omit conditional headers that trigger CORS preflights. The reader verifies each range against the snapshot's pinned strong ETag and byte bounds.
- `chronozarr prepare-overview-history` builds a separate `overview-pixel-history-v1` packet index for selected overview levels of an immutable generation. Viewer catalog entries can declare `history` and `overviewHistory` descriptors for verified single-pixel charts. The viewer falls back to ordinary Zarr reads when an index is unavailable.
- See [Publish a permanent link](publish.md#exact-pixel-history-snapshots) and [Hosting requirements](hosting-requirements.md) for preparation and host checks.

## Viewer and reader

- Concurrent overview reads for overlapping Zarr ranges share one in-flight request in the JavaScript reader.
- The viewer keeps the store form compact on narrow screens.
- The viewer source under `js/demo/` is split into focused modules for contrast, charts, chrome, GPU pooling, pumps, URL state, and wave loading. The bundled viewer artifact and self-hosting commands are unchanged.

## Compatibility and removals

- In-place migration of v0.2 stores is removed. `chronozarr convert` refuses v0.2 store directories and directs callers to convert again from the original source rasters. The `--in-place` and `--backup` CLI flags are removed.
- The `ingest` and `nisar` extras are removed from the published PyPI package metadata. Repository examples install them from `uv` dependency groups with `uv sync --group ingest` and `uv sync --group nisar`.
