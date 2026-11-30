# chronozarr 0.5.3

Candidate: Python and npm **0.5.3** are not published. The available release is 0.5.2.
See [development installs](development.md) to test this source checkout.

This patch preserves source validity during raster conversion and makes append
publication reliable on filesystems with coarse timestamps. The store format
and JavaScript reader are unchanged.

## Raster conversion

- Explicit masks on individual GeoTIFF bands now contribute to the store's
  shared mask. A pixel is valid only when every selected data band is valid.
  Alpha precedence, nodata overrides and raw stored values are preserved.
  When bands represent dates, each date uses only its selected bands' masks.
- Local TIFF `.aux.xml` metadata is read whether or not the file has a `.msk`.
  Scale and nodata no longer depend on mask-sidecar presence. Added, changed or
  removed local sidecars invalidate an already planned conversion.
- Masked raster work staged by an older converter is refused on resume. Keep
  that work for inspection and restart with a fresh `--work-dir`. Unmasked
  conversion fingerprints retain their earlier semantics.

If an earlier conversion discarded a per-band mask, convert again from the
original rasters with a fresh work directory. Upgrading cannot infer source
validity from the stored values, and store validation cannot detect that loss.

## Append and export

- Append compares object contents when size and modification time are equal.
  This prevents changed metadata, time coordinates or shards from being skipped
  on a coarse-timestamp filesystem. Its report counts the objects actually
  published. Existing inconsistent metadata is not repaired automatically.
- Content comparison streams at most 1 MiB per read. In the worst case it adds
  two reads of the existing store's bytes, beyond append's existing staging
  copy, validation and publication work. Allow for that local I/O when sizing
  an append.
- UTC export selectors ending in `Z` can omit minutes or seconds and still name
  an exact instant. `2024-03-01T12:30Z` means `12:30:00Z`, regardless of the
  stored fractional precision. Without `Z`, the same selector keeps its minute
  prefix meaning.

## Viewer follow-ups

Programmatic cache pressure can leave automatic contrast ranges stale or let
masked outliers affect the range. This was reproduced with a reader cache
smaller than the visible frame and with heavy mask preloading through the reader
API. Stored samples and GPU validity masks remain correct. In those cases,
restoring cache capacity, reloading the visible data and masks, then toggling
auto exposure restored the range. These display issues remain open follow-ups.
