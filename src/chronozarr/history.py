"""Prepare immutable Zarr snapshots for opt-in exact pixel histories."""

from __future__ import annotations

import shutil
from pathlib import Path

import zarr
from zarr.codecs import ZstdCodec

from chronozarr import schema
from chronozarr._consolidate import consolidate_zarr_metadata
from chronozarr._file_lock import local_store_write_lock
from chronozarr._history_index import build_history_index
from chronozarr._local_output import _prepare_destination, _private_output, _publish_output
from chronozarr._overview_history import prepare_overview_history

__all__ = ["build_history_index", "prepare_history", "prepare_overview_history"]


def _repack(source: zarr.Array, group: zarr.Group, name: str, cell: int) -> None:
    """Write one complete spatial shard per date and keep the original stored values."""
    lead = source.shape[1:-2]
    packet = schema.HISTORY_PACKET_SIZE
    attributes = source.attrs.asdict()
    if source.ndim == 4:
        attributes[schema.STORAGE_PROFILE_ATTR] = schema.HISTORY_PROFILE
        attributes[schema.HISTORY_BASE_SHARD_TIME_ATTR] = (
            source.shards[0] if source.shards else None
        )
    target = group.create_array(
        name,
        shape=source.shape,
        dtype=source.dtype,
        chunks=(1, *((1,) if lead else ()), packet, packet),
        shards=(1, *lead, cell, cell),
        fill_value=source.fill_value,
        dimension_names=schema.DIMENSIONS if lead else schema.PLANE_DIMENSIONS,
        compressors=ZstdCodec(level=5),
        filters=None,
        attributes=attributes,
        # Float equality does not distinguish -0 from +0 or preserve NaN payloads.
        config={"write_empty_chunks": source.dtype.kind == "f"},
    )
    height, width = source.shape[-2:]
    for date in range(source.shape[0]):
        for y in range(0, height, cell):
            for x in range(0, width, cell):
                key = (date, ..., slice(y, min(y + cell, height)), slice(x, min(x + cell, width)))
                target[key] = source[key]


def prepare_history(source: str | Path, output: str | Path) -> str:
    """Write a new generation with `store.zarr` and `history`. Return the manifest's SHA-256.

    Append or correct the source, then prepare a fresh output path for the next generation.
    """
    requested = Path(output)
    destination = _prepare_destination(requested)
    if destination.exists():
        raise FileExistsError(f"{requested} already exists. Choose a new snapshot path.")
    with local_store_write_lock(
        Path(source),
        invalid_message=f"{source} is not a local Zarr directory",
        conflict_message=(
            f"cannot prepare history while another writer holds the lock for {source}"
        ),
    ) as original:
        if destination.is_relative_to(original):
            raise ValueError("the snapshot must be outside the source store")
        root = zarr.open_group(original, mode="r", zarr_format=3, use_consolidated=False)
        if root.attrs.get(schema.STORAGE_PROFILE_ATTR) == schema.HISTORY_PROFILE:
            raise ValueError("prepare a new snapshot from the ordinary source store")
        problems = schema.validate(original)
        if problems:
            raise ValueError("source does not validate:\n  " + "\n  ".join(problems[:5]))
        metadata = schema.parse_root_attrs(root.attrs.asdict()).chronozarr
        level = schema.get_group(root, "0", "source")
        arrays = [metadata.variable]
        if metadata.mask_variable:
            arrays.append(metadata.mask_variable)
        data = schema.get_array(level, metadata.variable, "level 0")
        cell = schema.cell_size(data, "level 0/data")
        packet = schema.HISTORY_PACKET_SIZE
        if not packet <= cell <= 512 or cell % packet:
            raise ValueError(
                f"source cell size must be a multiple of {packet} between {packet} and 512"
            )

        def omit(directory: str, names: list[str]) -> set[str]:
            path = Path(directory)
            if any((path / name).is_symlink() for name in names):
                raise ValueError("the source store contains a symbolic link")
            return set(arrays) if path == original / "0" else set()

        with _private_output(destination, prefix=".chronozarr-history-") as scratch:
            generation = scratch / "generation"
            store = generation / "store.zarr"
            shutil.copytree(original, store, ignore=omit)
            canonical = zarr.open_group(store, mode="r+", zarr_format=3, use_consolidated=False)
            native = schema.get_group(canonical, "0", "snapshot")
            for name in arrays:
                _repack(schema.get_array(level, name, "level 0"), native, name, cell)
            # Normal append length hints describe the source layout, not the repacked shards.
            attributes = canonical.attrs.asdict()["chronozarr"]
            if not isinstance(attributes, dict):
                raise ValueError("snapshot is missing its chronozarr attributes")
            attributes.pop("shard_bytes", None)
            canonical.attrs["chronozarr"] = attributes
            canonical.attrs[schema.STORAGE_PROFILE_ATTR] = schema.HISTORY_PROFILE
            consolidate_zarr_metadata(store)
            problems = schema.validate(store)
            if problems:
                raise ValueError("snapshot does not validate:\n  " + "\n  ".join(problems[:5]))
            digest = build_history_index(store, generation / "history")
            _publish_output(generation, requested, destination, None)
    return digest
