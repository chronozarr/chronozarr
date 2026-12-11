"""Build the optional exact point-history index from immutable Zarr v3 shards."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import struct
from collections.abc import Mapping
from pathlib import Path

import google_crc32c
import numpy as np

PROFILE = "exact-pixel-history-v1"
_PAGE_DATES = 16
_CELL = 32
_ABSENT = (1 << 64) - 1
_MAX_SAFE_INTEGER = (1 << 53) - 1
_PAIR = struct.Struct("<QQ")
_CRC = struct.Struct("<I")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_STRONG_TAG = re.compile(r'"[\x21\x23-\x7e]+"')
_UNSAFE_SEGMENT = re.compile(r"[/\\:\x00-\x1f\x7f-\x9f\ud800-\udfff]")
_DTYPES = {"uint8", "uint16", "int16", "float32"}


def _metadata(path: Path, *, mask: bool = False) -> tuple[bytes, tuple[int, ...], int]:
    """Accept the discrete one-date layout consumed by the history reader."""
    body = path.read_bytes()
    try:
        meta = json.loads(body)
        shape = tuple(meta["shape"])
        storage = meta["chunk_grid"]
        outer = storage["configuration"]["chunk_shape"]
        tile_size = outer[-1]
        (sharding,) = meta["codecs"]
        config = sharding["configuration"]
        bytes_codec, compressor = config["codecs"]
        index_bytes, index_crc = config["index_codecs"]
        dtype = meta["data_type"]
        leading = [1] if mask else [1, shape[1]]
        endian = bytes_codec.get("configuration", {}).get("endian")
        if (
            meta["zarr_format"] == 3
            and meta["node_type"] == "array"
            and not meta.get("storage_transformers")
            and len(shape) == (3 if mask else 4)
            and all(type(n) is int and 0 < n <= _MAX_SAFE_INTEGER for n in shape)
            and (dtype == "uint8" and meta["fill_value"] == 0 if mask else dtype in _DTYPES)
            and storage["name"] == "regular"
            and type(tile_size) is int
            and _CELL <= tile_size <= 512
            and tile_size % _CELL == 0
            and outer == [*leading, tile_size, tile_size]
            and meta["chunk_key_encoding"]
            == {"name": "default", "configuration": {"separator": "/"}}
            and sharding["name"] == "sharding_indexed"
            and config["chunk_shape"] == [*([1] * len(leading)), _CELL, _CELL]
            and config["index_location"] == "end"
            and bytes_codec["name"] == "bytes"
            and (endian == "little" or (dtype == "uint8" and endian is None))
            and compressor["name"] == "zstd"
            and index_bytes == {"name": "bytes", "configuration": {"endian": "little"}}
            and index_crc == {"name": "crc32c"}
        ):
            return body, shape, tile_size
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        pass
    raise ValueError(f"{path}: expected Zarr v3 one-date exact history shards")


def _check_validators(validators: Mapping) -> None:
    for digest, binding in validators.items():
        if (
            not isinstance(digest, str)
            or _DIGEST.fullmatch(digest) is None
            or not isinstance(binding, (list, tuple))
            or len(binding) != 2
            or type(binding[0]) is not int
            or not 0 < binding[0] <= _MAX_SAFE_INTEGER
            or not isinstance(binding[1], str)
            or _STRONG_TAG.fullmatch(binding[1]) is None
        ):
            raise ValueError("history validators need a SHA-256, length and strong ETag")


def _reference(digest: str, size: int, validators: Mapping) -> list:
    binding = validators.get(digest)
    if binding is None:
        return [digest, size]
    if binding[0] != size:
        raise ValueError(f"history validator length differs from object {digest}")
    return [digest, size, binding[1]]


def _shard(
    path: Path, cells: int, channels: int, validators: Mapping
) -> tuple[list | None, np.ndarray | None]:
    """Read the canonical footer and hash the whole shard using bounded reads."""
    try:
        source = path.open("rb")
    except FileNotFoundError:
        return None, None
    index_size = _PAIR.size * cells * channels + _CRC.size
    with source:
        size = os.fstat(source.fileno()).st_size
        payload_size = size - index_size
        if payload_size < 0 or size > _MAX_SAFE_INTEGER:
            raise ValueError(f"{path}: invalid shard length")
        source.seek(payload_size)
        footer = source.read(index_size)
        if len(footer) != index_size:
            raise ValueError(f"{path}: truncated shard index")
        pairs = footer[: -_CRC.size]
        if google_crc32c.value(pairs) != _CRC.unpack_from(footer, len(pairs))[0]:
            raise ValueError(f"{path}: invalid shard index checksum")
        for offset, length in _PAIR.iter_unpack(pairs):
            if offset == length == _ABSENT:
                continue
            if length == 0 or offset + length > payload_size:
                raise ValueError(f"{path}: shard index range outside its payload")
        source.seek(0)
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    entries = np.frombuffer(pairs, dtype="<u8").reshape(channels, cells, 2).transpose(1, 0, 2)
    return _reference(digest, size, validators), entries


def _json_bytes(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def _put(objects: Path, body: bytes, validators: Mapping) -> list:
    digest = hashlib.sha256(body).hexdigest()
    path = objects / digest
    ref = _reference(digest, len(body), validators)
    try:
        with path.open("xb") as destination:
            destination.write(body)
    except FileExistsError:
        if path.read_bytes() != body:
            raise ValueError(f"{path}: history object does not match its digest") from None
    return ref


def _tile_receipt(
    data_chunks: Path,
    tile: tuple[int, int],
    times: int,
    bands: int,
    cells: int,
    mask_chunks: Path | None,
    objects: Path,
    validators: Mapping,
) -> list:
    row, col = tile
    pages = []
    for first in range(0, times, _PAGE_DATES):
        count = min(_PAGE_DATES, times - first)
        table = np.full((cells, bands + (mask_chunks is not None), count, 2), _ABSENT, dtype="<u8")
        shards = []
        for date in range(count):
            t = first + date
            data, entries = _shard(data_chunks / f"{t}/0/{row}/{col}", cells, bands, validators)
            if entries is not None:
                table[:, :bands, date, :] = entries
            validity = None
            if mask_chunks is not None:
                validity, entries = _shard(mask_chunks / f"{t}/{row}/{col}", cells, 1, validators)
                if entries is not None:
                    table[:, bands:, date, :] = entries
            shards.append([data, validity])
        pages.append({"index": _put(objects, table.tobytes(), validators), "shards": shards})
    return _put(objects, _json_bytes({"tile": tile, "pages": pages}), validators)


def build_history_index(store: Path, output: Path, *, validators: Mapping | None = None) -> str:
    """Write a new index for a stable, private Zarr snapshot and return its manifest SHA-256.

    The caller must prevent writes to the snapshot during construction and keep its published
    generation immutable. Optional validators are observed provider ETags bound to verified
    object SHA-256 and length. Entries without a validator require whole-object verification.
    """
    validators = {} if validators is None else validators
    _check_validators(validators)
    root = (store / "zarr.json").read_bytes()
    group = json.loads(root)
    if (
        not isinstance(group, dict)
        or group.get("zarr_format") != 3
        or group.get("node_type") != "group"
    ):
        raise ValueError(f"{store}: expected a Zarr v3 group")
    attributes = group.get("attributes", {})
    if not isinstance(attributes, dict):
        raise ValueError(f"{store}: expected Zarr group attributes")
    cz = attributes.get("chronozarr", {})
    if not isinstance(cz, dict):
        raise ValueError(f"{store}: expected ChronoZarr attributes")
    variable = cz.get("variable", "data")
    if (
        not isinstance(variable, str)
        or variable in ("", ".", "..")
        or _UNSAFE_SEGMENT.search(variable)
    ):
        raise ValueError("history data variable must be a safe single path segment")
    level = store / "0"
    data_path = level / variable
    data, (times, bands, height, width), tile_size = _metadata(data_path / "zarr.json")
    mask = None
    mask_chunks = None
    mask_path = level / "mask" / "zarr.json"
    mask_variable = cz.get("mask_variable")
    if mask_variable not in (None, "mask"):
        raise ValueError("history validity variable must be mask")
    if mask_variable == "mask" or ("chronozarr" not in attributes and mask_path.is_file()):
        mask, mask_shape, mask_tile_size = _metadata(mask_path, mask=True)
        if mask_shape != (times, height, width) or mask_tile_size != tile_size:
            raise ValueError(f"{mask_path}: history mask grid differs from data")
        mask_chunks = mask_path.parent / "c"

    output.mkdir()
    try:
        objects = output / "objects"
        objects.mkdir()
        tiles = {}
        cells = (tile_size // _CELL) ** 2
        for row in range((height + tile_size - 1) // tile_size):
            for col in range((width + tile_size - 1) // tile_size):
                tiles[f"{row}/{col}"] = _tile_receipt(
                    data_path / "c",
                    (row, col),
                    times,
                    bands,
                    cells,
                    mask_chunks,
                    objects,
                    validators,
                )
        manifest = _json_bytes(
            {
                "profile": PROFILE,
                "root": hashlib.sha256(root).hexdigest(),
                "data": hashlib.sha256(data).hexdigest(),
                "mask": None if mask is None else hashlib.sha256(mask).hexdigest(),
                "tiles": tiles,
            }
        )
        staged = output / ".manifest.json.tmp"
        staged.write_bytes(manifest)
        staged.replace(output / "manifest.json")
        return hashlib.sha256(manifest).hexdigest()
    except BaseException:
        shutil.rmtree(output, ignore_errors=True)
        raise
