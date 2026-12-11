"""The exact-history directory contains references to ordinary Zarr packets."""

from __future__ import annotations

import hashlib
import json
import struct

import google_crc32c
import numpy as np
import pytest
import zarr
from numcodecs import Zstd
from zarr.codecs import ZstdCodec

from chronozarr._history_index import PROFILE, build_history_index

pytestmark = pytest.mark.unit
_END = (1 << 64) - 1


def _make_store(path, dtype="uint16", *, mask=True, variable="data"):
    root = zarr.open_group(path, mode="w", zarr_format=3)
    level = root.create_group("0")
    compressor = ZstdCodec(level=5)
    data = level.create_array(
        variable,
        shape=(17, 2, 45, 67),
        dtype=dtype,
        chunks=(1, 1, 32, 32),
        shards=(1, 2, 64, 64),
        fill_value=0,
        compressors=compressor,
        config={"write_empty_chunks": False},
    )
    validity = None
    if mask:
        validity = level.create_array(
            "mask",
            shape=(17, 45, 67),
            dtype="uint8",
            chunks=(1, 32, 32),
            shards=(1, 64, 64),
            fill_value=0,
            compressors=compressor,
            config={"write_empty_chunks": False},
        )
    return data, validity


def _sha(body):
    return hashlib.sha256(body).hexdigest()


def _object(index, ref):
    body = (index / "objects" / ref[0]).read_bytes()
    assert len(body) == ref[1]
    assert _sha(body) == ref[0]
    return body


def _tile(index, row=0, col=0):
    manifest = json.loads((index / "manifest.json").read_bytes())
    ref = manifest["tiles"][f"{row}/{col}"]
    receipt = json.loads(_object(index, ref))
    assert receipt["tile"] == [row, col]
    return manifest, receipt["pages"]


def test_index_follows_root_data_variable_and_mask_declaration(tmp_path):
    store, index = tmp_path / "store", tmp_path / "history"
    variable = "surface reflectance β 𐐷#"
    data, mask = _make_store(store, variable=variable)
    root = zarr.open_group(store, mode="r+")
    root.attrs["chronozarr"] = {"variable": variable, "mask_variable": "mask"}
    data[0, 0, 0, 0] = 9
    mask[0, 0, 0] = 1

    build_history_index(store, index)
    manifest, pages = _tile(index)
    assert manifest["data"] == _sha((store / "0" / variable / "zarr.json").read_bytes())
    assert manifest["mask"] == _sha((store / "0/mask/zarr.json").read_bytes())
    data_shard = (store / "0" / variable / "c/0/0/0/0").read_bytes()
    mask_shard = (store / "0/mask/c/0/0/0").read_bytes()
    assert pages[0]["shards"][0] == [
        [_sha(data_shard), len(data_shard)],
        [_sha(mask_shard), len(mask_shard)],
    ]


@pytest.mark.parametrize(
    "variable",
    [None, "", ".", "..", "dir/data", "dir\\data", "C:drive", "bad\x00name", "bad\ud800name"],
)
def test_reject_unsafe_data_variable(tmp_path, variable):
    store, index = tmp_path / "store", tmp_path / "history"
    _make_store(store, mask=False)
    root = store / "zarr.json"
    document = json.loads(root.read_bytes())
    document["attributes"]["chronozarr"] = {"variable": variable}
    root.write_text(json.dumps(document), encoding="utf-8")
    with pytest.raises(ValueError, match="safe single path segment"):
        build_history_index(store, index)
    assert not index.exists()


@pytest.mark.parametrize("dtype", ["uint8", "uint16", "int16", "float32"])
def test_sparse_edge_and_validity_packets_match_standard_zarr(tmp_path, dtype):
    store, index = tmp_path / "store", tmp_path / "history"
    data, mask = _make_store(store, dtype)
    y, x = 44, 66
    if dtype == "float32":
        # Preserve distinct stored bits without passing them through a scalar float conversion.
        data[0, 0, y, x - 1 : x + 1] = np.array([0x7FC12345, 0x80000000], dtype="<u4").view("<f4")
    else:
        data[0, 0, y, x] = -23 if dtype == "int16" else 23
    data[15, 1, y, x] = 129
    data[16, 0, y, x] = 231
    mask[0, y, x] = 1
    mask[2, y, x] = 1  # This date has no data shard and a valid fill value.
    mask[16, y, x] = 1
    assert build_history_index(store, index) == _sha((index / "manifest.json").read_bytes())
    manifest, pages = _tile(index, col=1)
    assert manifest["profile"] == PROFILE
    assert manifest["root"] == _sha((store / "zarr.json").read_bytes())
    assert manifest["data"] == _sha((store / "0/data/zarr.json").read_bytes())
    assert manifest["mask"] == _sha((store / "0/mask/zarr.json").read_bytes())
    assert set(manifest["tiles"]) == {"0/0", "0/1"}
    assert [len(page["shards"]) for page in pages] == [16, 1]
    assert pages[0]["shards"][2][0] is None
    assert pages[0]["shards"][2][1] is not None
    assert pages[0]["shards"][3] == [None, None]

    data_array = zarr.open_array(store / "0/data", mode="r")
    mask_array = zarr.open_array(store / "0/mask", mode="r")
    for first, page in zip((0, 16), pages, strict=True):
        count = len(page["shards"])
        records = np.frombuffer(_object(index, page["index"]), dtype="<u8").reshape(4, 3, count, 2)
        # Tile 0/1 starts at (y=0, x=64), so this pixel belongs to inner cell 1/0.
        cell = records[2]
        for date, (data_ref, mask_ref) in enumerate(page["shards"]):
            t = first + date
            for channel, ref in enumerate((data_ref, data_ref, mask_ref)):
                offset, length = (int(n) for n in cell[channel, date])
                sample_dtype = np.dtype("u1" if channel == 2 else dtype).newbyteorder("<")
                if offset == length == _END:
                    actual = bytes(sample_dtype.itemsize)
                else:
                    key = f"0/mask/c/{t}/0/1" if channel == 2 else f"0/data/c/{t}/0/0/1"
                    shard = (store / key).read_bytes()
                    assert ref == [_sha(shard), len(shard)]
                    chunk = Zstd().decode(shard[offset : offset + length])
                    within = (y % 32 * 32 + x % 32) * sample_dtype.itemsize
                    actual = chunk[within : within + sample_dtype.itemsize]
                expected = mask_array[t, y, x] if channel == 2 else data_array[t, channel, y, x]
                assert actual == np.asarray(expected, dtype=sample_dtype).tobytes()


def test_append_and_correction_reuse_unchanged_pages(tmp_path):
    store = tmp_path / "store"
    data, _ = _make_store(store, mask=False)
    data[2, 0, 0, 0] = 7
    data[16, 1, 0, 0] = 9
    before = tmp_path / "before"
    before_digest = build_history_index(store, before)
    before_manifest, before_pages = _tile(before)
    assert before_manifest["mask"] is None
    old_objects = {p.name: p.read_bytes() for p in (before / "objects").iterdir()}

    appended = tmp_path / "appended"
    data.resize((18, *data.shape[1:]))
    data[17, 0, 0, 0] = 11
    assert build_history_index(store, appended) != before_digest
    _, appended_pages = _tile(appended)
    assert appended_pages[0] == before_pages[0]
    assert len(appended_pages[1]["shards"]) == 2

    corrected = tmp_path / "corrected"
    data[2, 0, 0, 0] = 8
    build_history_index(store, corrected)
    _, corrected_pages = _tile(corrected)
    assert corrected_pages[0]["shards"][2] != appended_pages[0]["shards"][2]
    assert corrected_pages[1] == appended_pages[1]
    assert {p.name: p.read_bytes() for p in (before / "objects").iterdir()} == old_objects
    assert _sha((before / "manifest.json").read_bytes()) == before_digest
    with pytest.raises(FileExistsError):
        build_history_index(store, before)


def test_bind_only_strong_provider_validators_with_verified_lengths(tmp_path):
    store = tmp_path / "store"
    data, _ = _make_store(store, mask=False)
    data[0, 0, 0, 0] = 8
    first = tmp_path / "first"
    build_history_index(store, first)
    _, pages = _tile(first)
    digest, size = pages[0]["shards"][0][0]
    page_digest, page_size = pages[0]["index"]
    bound = tmp_path / "bound"
    bindings = {digest: [size, '"opaque-shard"'], page_digest: [page_size, '"opaque-page"']}
    build_history_index(store, bound, validators=bindings)
    _, pages = _tile(bound)
    assert pages[0]["shards"][0][0] == [digest, size, '"opaque-shard"']
    assert pages[0]["index"] == [page_digest, page_size, '"opaque-page"']
    assert pages[1]["shards"][0] == [None, None]
    invalid = tmp_path / "invalid"
    with pytest.raises(ValueError, match="strong ETag"):
        build_history_index(store, invalid, validators={digest: [size, 'W/"opaque-shard"']})
    with pytest.raises(ValueError, match="length differs"):
        build_history_index(store, invalid, validators={digest: [size + 1, '"opaque-shard"']})
    assert not invalid.exists()


@pytest.mark.parametrize("damage", ["checksum", "range"])
def test_reject_corrupt_native_indexes(tmp_path, damage):
    store, index = tmp_path / "store", tmp_path / "history"
    data, _ = _make_store(store, mask=False)
    data[0, 0, 0, 0] = 8
    shard = store / "0/data/c/0/0/0/0"
    body = bytearray(shard.read_bytes())
    start = len(body) - 8 * 16 - 4
    if damage == "checksum":
        body[-1] ^= 1
    else:
        struct.pack_into("<QQ", body, start, start, 1)
        struct.pack_into("<I", body, len(body) - 4, google_crc32c.value(bytes(body[start:-4])))
    shard.write_bytes(body)
    with pytest.raises(ValueError, match=damage):
        build_history_index(store, index)
    assert not index.exists()
