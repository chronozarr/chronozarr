"""Write immutable point-history packets from the stored Zarr overviews."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import numpy as np
import zarr
from numcodecs import Zstd

from chronozarr import schema
from chronozarr._file_lock import local_store_write_lock
from chronozarr._history_index import _PAGE_DATES, _json_bytes, _put
from chronozarr._local_output import _prepare_destination, _private_output, _publish_output

_PROFILE = "overview-pixel-history-v1"
_TILE = 512
_BLOCK = schema.HISTORY_PACKET_SIZE


def _store_address(store_url: str) -> str:
    url = urlsplit(store_url)
    if (
        url.scheme not in ("http", "https")
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
    ):
        raise ValueError("store_url must be an absolute, path-versioned HTTP(S) URL")
    path = url.path if url.path.endswith("/") else url.path + "/"
    return urlunsplit((url.scheme, url.netloc, path, "", ""))


def _tile_receipt(
    arrays: list[zarr.Array], tile: tuple[int, int, int], objects: Path, codec: Zstd
) -> list:
    _, row, col = tile
    data = arrays[0]
    y, x = row * _TILE, col * _TILE
    height = min(_TILE, data.shape[-2] - y)
    width = min(_TILE, data.shape[-1] - x)
    pages = []
    for first in range(0, data.shape[0], _PAGE_DATES):
        key = (slice(first, first + _PAGE_DATES), ..., slice(y, y + height), slice(x, x + width))
        planes = [np.asarray(array[key], dtype=array.dtype.newbyteorder("<")) for array in arrays]
        blocks = []
        for block_y in range(0, height, _BLOCK):
            for block_x in range(0, width, _BLOCK):
                block = (..., slice(block_y, block_y + _BLOCK), slice(block_x, block_x + _BLOCK))
                body = b"".join(plane[block].tobytes() for plane in planes)
                blocks.append(_put(objects, codec.encode(body), {}))
        pages.append(_put(objects, _json_bytes({"blocks": blocks}), {}))
    return _put(objects, _json_bytes({"tile": tile, "pages": pages}), {})


def prepare_overview_history(
    source: str | Path,
    output: str | Path,
    *,
    store_url: str,
    levels: Sequence[int] | None = None,
) -> str:
    """Pack existing overview values and return the manifest SHA-256.

    `store_url` identifies the immutable canonical Zarr generation. Prepare a new
    index and a new generation URL after an append or correction.
    """
    address = _store_address(store_url)
    requested = Path(output)
    destination = _prepare_destination(requested)
    if destination.exists():
        raise FileExistsError(f"{requested} already exists. Choose a new overview history path.")
    with local_store_write_lock(
        Path(source),
        invalid_message=f"{source} is not a local Zarr directory",
        conflict_message=(
            f"cannot prepare overview history while a writer holds the lock for {source}"
        ),
    ) as original:
        if destination.is_relative_to(original):
            raise ValueError("the overview history must be outside the source store")
        problems = schema.validate(original)
        if problems:
            raise ValueError("source does not validate:\n  " + "\n  ".join(problems[:5]))
        root = zarr.open_group(original, mode="r", zarr_format=3, use_consolidated=False)
        parsed = schema.parse_root_attrs(root.attrs.asdict())
        metadata = parsed.chronozarr
        selected = list(range(1, len(parsed.datasets))) if levels is None else list(levels)
        if not selected or any(
            type(lod) is not int or not 0 < lod < len(parsed.datasets) for lod in selected
        ):
            raise ValueError("choose existing overview levels greater than zero")
        variables = [
            name
            for name in (metadata.variable, metadata.mask_variable, metadata.coverage_variable)
            if name is not None
        ]
        root_bytes = (original / "zarr.json").read_bytes()
        with _private_output(destination, prefix=".chronozarr-overview-history-") as scratch:
            generation = scratch / "history"
            objects = generation / "objects"
            objects.mkdir(parents=True)
            indexed = {}
            codec = Zstd(level=5)
            for lod in sorted(set(selected)):
                group = schema.get_group(root, parsed.datasets[lod].path, "source")
                arrays = [schema.get_array(group, name, f"level {lod}") for name in variables]
                data = arrays[0]
                height, width = data.shape[-2:]
                tiles = {}
                for row in range((height + _TILE - 1) // _TILE):
                    for col in range((width + _TILE - 1) // _TILE):
                        tiles[f"{row}/{col}"] = _tile_receipt(
                            arrays, (lod, row, col), objects, codec
                        )
                indexed[str(lod)] = {
                    "shape": data.shape,
                    "dtype": data.dtype.name,
                    "mask": metadata.mask_variable is not None,
                    "coverage": metadata.coverage_variable is not None,
                    "tiles": tiles,
                }
            if (original / "zarr.json").read_bytes() != root_bytes:
                raise ValueError("the source metadata changed while preparing overview history")
            manifest = _json_bytes(
                {
                    "profile": _PROFILE,
                    "storeUrl": address,
                    "root": hashlib.sha256(root_bytes).hexdigest(),
                    "levels": indexed,
                }
            )
            (generation / "manifest.json").write_bytes(manifest)
            _publish_output(generation, requested, destination, None)
    return hashlib.sha256(manifest).hexdigest()
