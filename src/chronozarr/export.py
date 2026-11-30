"""Export decoded timesteps of a store as Cloud Optimized GeoTIFFs for GDAL and QGIS.

Each file holds every band of one timestep at one pyramid level, with true stored values,
so the values are the stored true values in the store's dtype (or, with `physical`, float32
physical values). Validity, scale, offset, units and band names become GeoTIFF metadata that GDAL
and QGIS read without chronozarr. `coverage` is not exported. Needs rasterio (`chronozarr[geo]`).

Rules, which keep every pixel's validity and value exactly as the store reads it:

1. Stored values (default). Dtype, values, `scales`, `offsets`, `units` and `descriptions`
   (band names) are written per band. A GDAL reader applies scale and offset itself.
2. A store with a `mask` gets a per-dataset internal GeoTIFF mask, 255 where the mask is 1, so a
   valid pixel is valid whatever its value and an invalid pixel is invalid whatever its value.
   The store's nodata is also written, but only when no valid pixel of that timestep holds that
   value and averaging an overview cannot create a collision; otherwise the mask alone carries
   validity.
3. A store without a mask whose nodata is a number keeps nodata: the GeoTIFF nodata is that
   value, no mask is written, and GDAL judges each band as the store does. These exports omit
   GDAL-generated overviews when a valid mean could collide with the sentinel. A store with
   neither writes neither (every pixel is valid; a stored 0 is data).
4. `physical`: float32 values `stored * scale + offset`, NaN where the pixel is invalid, written
   with nodata NaN. Scale and offset are not written again (the values already include them);
   `units` and `descriptions` are. A store's mask is written as in rule 2.
"""

from __future__ import annotations

import math
import os
import re
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from pathlib import Path
from uuid import uuid4

import numpy as np

from chronozarr.decode import ChronoStore, open_store

_DATE_PREFIX = re.compile(r"^\d{4}-\d{2}(-\d{2}([T ][\d:.]*Z?)?)?$")
_COG_BLOCK_SIZE = 512


def _timestamp_key(iso: str, precision: int) -> str:
    """Comparable UTC timestamp with a common fractional precision and no terminal Z."""
    clock, _, fraction = iso.replace(" ", "T").removesuffix("Z").partition(".")
    date, separator, time = clock.partition("T")
    if separator:
        # ISO instants may omit minutes or seconds; those fields are zero, rather
        # than a prefix of every instant in the written hour or minute.
        clock = f"{date}T{time}{':00' * (2 - time.count(':'))}"
    return f"{clock}.{fraction.ljust(precision, '0')}" if precision else clock


def select_times(spec: Sequence[str], times: Sequence[str]) -> list[int]:
    """Timestep indices picked by `spec`; all of them when `spec` is empty.

    Tokens (comma separated inside one item, or several items) are any of: `all`; an integer
    index (negative counts from the end); an index slice `start:stop[:step]` (stop exclusive);
    an ISO date prefix of at least year and month, `2024-03` or `2024-03-15`, selecting every
    timestep inside that period; or an inclusive range of such prefixes, `2020-01..2022-06`.
    `times` are the store's ISO-8601 timestamps. Raises ValueError naming the bad token.
    """
    n = len(times)
    tokens = [t.strip() for item in spec for t in item.split(",") if t.strip()]
    if not tokens:
        return list(range(n))
    dates = [*times, *(part for token in tokens for part in token.split(".."))]
    precision = max(len(date.removesuffix("Z").partition(".")[2]) for date in dates)
    keys = [_timestamp_key(time, precision) for time in times]

    def prefix(text: str) -> str:
        # A terminal Z denotes an instant. Without it, keep the written date/time
        # precision so a month, minute or fractional-second prefix selects its period.
        return _timestamp_key(text, precision) if text.endswith("Z") else text.replace(" ", "T")

    chosen: set[int] = set()
    for token in tokens:
        if token == "all":
            chosen.update(range(n))
        elif ".." in token:
            start, _, end = token.partition("..")
            if not (_DATE_PREFIX.match(start) and _DATE_PREFIX.match(end)):
                raise ValueError(
                    f"bad time range '{token}': use ISO date prefixes like 2020-01..2022-06"
                )
            start, end = prefix(start), prefix(end)
            chosen.update(
                i for i, t in enumerate(keys) if t[: len(start)] >= start and t[: len(end)] <= end
            )
        elif _DATE_PREFIX.match(token):
            selected_prefix = prefix(token)
            matches = [i for i, t in enumerate(keys) if t.startswith(selected_prefix)]
            if not matches:
                raise ValueError(
                    f"no timestep matches '{token}' (store spans {times[0]} to {times[-1]})"
                )
            chosen.update(matches)
        elif ":" in token:
            try:
                parts = [int(p) if p else None for p in token.split(":")]
                chosen.update(range(n)[slice(*parts)])
            except (ValueError, TypeError) as exc:
                raise ValueError(
                    f"bad index slice '{token}': use start:stop[:step] with integers"
                ) from exc
        elif re.fullmatch(r"-?\d+", token):
            index = int(token)
            if not -n <= index < n:
                raise ValueError(f"time index {index} out of range: the store has {n} timesteps")
            chosen.add(index % n)
        else:
            raise ValueError(
                f"cannot parse time selector '{token}': use an index, start:stop[:step], "
                "an ISO date prefix such as 2024-03, a range A..B, or all"
            )
    if not chosen:
        raise ValueError(f"no timesteps selected by {list(spec)}")
    return sorted(chosen)


def _file_stem(iso: str) -> str:
    """`2024-03-01` for midnight timestamps, `2024-03-01T120000Z` otherwise."""
    date, _, clock = iso.partition("T")
    if not clock or clock.rstrip("Z").replace(":", "").strip("0.") == "":
        return date
    return f"{date}T{clock.rstrip('Z').replace(':', '')}Z"


def _band_metadata(store: ChronoStore) -> list[tuple[str, float, float, str | None]]:
    """(name, scale, offset, units) per band; a missing scale is 1 and a missing offset is 0."""
    return [
        (
            band.name,
            1.0 if band.scale is None else band.scale,
            0.0 if band.offset is None else band.offset,
            band.units,
        )
        for band in store.attrs.bands
    ]


def _nodata_tag(
    nodata: int | float | None, values: np.ndarray, plane: np.ndarray | None
) -> int | float | None:
    """The GeoTIFF nodata for stored `values` (band, y, x): the store's nodata, unless the store
    has a mask `plane` (y, x) and a valid pixel holds that value."""
    if nodata is None:
        return None
    if plane is not None and (values[:, plane > 0] == nodata).any():
        return None
    return nodata


def _overview_can_hit_nodata(dtype: np.dtype, nodata: int | float | None) -> bool:
    """Whether a finite sentinel could coincide with a valid GDAL average."""
    if nodata is None or not math.isfinite(nodata):
        return False
    if dtype.kind in "iu":
        limits = np.iinfo(dtype)
        return limits.min < nodata < limits.max
    return True


@contextmanager
def _cog_output(target: Path) -> Iterator[Path]:
    """Publish a completed sibling file without replacing an existing destination."""
    temporary = target.with_name(f".chronozarr-export-{uuid4().hex}.tif")
    # Exclusive creation reserves our name and keeps the normal output mode/umask.
    # Close it before GDAL writes, and all GDAL handles close before linking on Windows.
    with temporary.open("xb"):
        pass
    try:
        yield temporary
        # Unlike rename on POSIX, link refuses even a destination created after preflight.
        # Unsupported filesystems fail safely; copying or replacing here could clobber it.
        os.link(temporary, target)
    except BaseException as error:
        try:
            temporary.unlink(missing_ok=True)
        except OSError as cleanup_error:
            error.add_note(f"could not remove temporary COG {temporary}: {cleanup_error}")
        raise
    else:
        # Publication succeeded: failure to remove the spare link cannot fail the export.
        with suppress(OSError):
            temporary.unlink()


def export_cog(
    store: ChronoStore | str | Path,
    out_dir: str | Path,
    *,
    level: int = 0,
    times: Sequence[int] | None = None,
    physical: bool = False,
) -> list[Path]:
    """Write one COG per timestep into `out_dir` and return the paths, in time order.

    `store` is an opened store, a local path or an https URL. Files are named
    `L<level>_<date>.tif`. One timestep of the level is held in memory at a time, so pick a
    coarser `level` for very large stores. An existing file of the same name is an error.
    Each file is completed beside its destination and published without replacement;
    the output filesystem must support hard links.
    `physical` writes float32 physical values instead of the stored values; see the module
    docstring for how validity, scale and offset are written.
    """
    import rasterio
    import rasterio.shutil  # ty: ignore[unresolved-import]  # compiled module, no stub
    from rasterio.io import MemoryFile
    from rasterio.transform import Affine

    opened = store if isinstance(store, ChronoStore) else open_store(store)
    if not 0 <= level < len(opened.levels):
        raise ValueError(
            f"level {level} out of range: store has levels 0..{len(opened.levels) - 1}"
        )
    selected = list(range(len(opened.times))) if times is None else [int(t) for t in times]
    lod = opened.levels[level]
    bands = _band_metadata(opened)
    iso_times = opened.attrs.times
    out = Path(out_dir)
    targets = [out / f"L{level}_{_file_stem(iso_times[t])}.tif" for t in selected]
    if len(set(targets)) != len(targets):
        raise ValueError(
            "selected timesteps produce duplicate output filenames; "
            "choose each timestamp only once"
        )
    clashes = [p for p in targets if p.exists()]
    if clashes:
        raise FileExistsError(
            f"{len(clashes)} output file(s) already exist, for example {clashes[0]}; "
            "choose an empty out_dir"
        )
    out.mkdir(parents=True, exist_ok=True)

    for t, target in zip(selected, targets, strict=True):
        plane = opened.read_mask(t, level)
        tag: int | float | None
        if physical:
            values = np.asarray(opened.physical(t, level))
            tag = float("nan")
        else:
            values = np.asarray(opened.read(t, level))
            tag = _nodata_tag(lod.nodata, values, plane)
        n_band, height, width = values.shape
        overviews = "AUTO"
        if max(height, width) > _COG_BLOCK_SIZE and _overview_can_hit_nodata(values.dtype, tag):
            # GDAL changes a valid mean that equals its nodata tag. An internal mask
            # can carry validity alone; with per-band nodata, keep the base resolution.
            if plane is not None:
                tag = None
            else:
                overviews = "NONE"
        with MemoryFile() as memory:
            with memory.open(
                driver="GTiff",
                width=width,
                height=height,
                count=n_band,
                dtype=values.dtype,
                crs=opened.crs.to_string(),
                transform=Affine(*lod.transform),
                nodata=tag,
                tiled=True,
                blockxsize=_COG_BLOCK_SIZE,
                blockysize=_COG_BLOCK_SIZE,
            ) as dst:
                dst.write(values)
                if plane is not None:
                    dst.write_mask(np.where(plane > 0, 255, 0).astype(np.uint8))
                dst.descriptions = [name for name, *_ in bands]
                if not physical:
                    dst.scales = [scale for _, scale, _, _ in bands]
                    dst.offsets = [offset for _, _, offset, _ in bands]
                if any(units for *_, units in bands):
                    dst.units = [units or "" for *_, units in bands]
                dst.update_tags(
                    CHRONOZARR_TIME=iso_times[t],
                    CHRONOZARR_LEVEL=str(level),
                    CHRONOZARR_TIMESTEP=str(t),
                )
            with _cog_output(target) as temporary, memory.open() as src:
                rasterio.shutil.copy(
                    src,
                    temporary,
                    driver="COG",
                    compress="DEFLATE",
                    predictor="YES",
                    blocksize=_COG_BLOCK_SIZE,
                    overviews=overviews,
                    overview_resampling="AVERAGE",
                )
    return targets
