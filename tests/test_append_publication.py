"""Append publication must not equate filesystem timestamp ties with identical bytes."""

from __future__ import annotations

import os
from importlib import import_module
from pathlib import Path

import numpy as np
import pytest
import zarr

import chronozarr
from tests.narrow import array_at
from tests.synthetic import make_da

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("sharded", [False, True], ids=["unsharded", "partial-shard"])
def test_equal_timestamps_publish_same_size_changed_metadata(tmp_path, monkeypatch, sharded):
    values = (100 + np.arange(13 * 4, dtype=np.uint16)).reshape(13, 1, 2, 2)
    data = make_da(values, ["signal"])
    store = tmp_path / "store"
    chronozarr.encode(
        data.isel(time=slice(12)),
        store,
        n_lods=1,
        chunk_size=16,
        nodata=None,
        workers=1,
        shard=sharded,
        **({"shard_time": 16} if sharded else {}),
    )
    before = {str(p.relative_to(store)): p.read_bytes() for p in store.rglob("*") if p.is_file()}
    old_inodes = {key: (store / key).stat().st_ino for key in before}
    module = import_module("chronozarr.append")
    write = module._write
    tied_changes = set()

    def write_with_coarse_timestamps(target, *args, **kwargs):
        prior = {
            str(p.relative_to(target.path)): (p.read_bytes(), p.stat().st_mtime_ns)
            for p in target.path.rglob("*")
            if p.is_file()
        }
        write(target, *args, **kwargs)
        # Model a timestamp tie at the write boundary, preserving actual bytes and sizes.
        # This does not replace the publication selector or its stat snapshots.
        for key, (contents, stamp) in prior.items():
            path = target.path / key
            if path.is_file() and path.stat().st_size == len(contents):
                if path.read_bytes() != contents:
                    tied_changes.add(key)
                os.utime(path, ns=(path.stat().st_atime_ns, stamp))

    monkeypatch.setattr(module, "_write", write_with_coarse_timestamps)
    report = chronozarr.append(store, data.isel(time=slice(12, 13)), workers=1)
    assert {"0/data/zarr.json", "0/time/zarr.json"} <= tied_changes
    assert chronozarr.validate(store) == []
    for consolidated in (False, True):
        root = zarr.open_group(store, mode="r", use_consolidated=consolidated)
        np.testing.assert_array_equal(array_at(root, "0/data")[:], values)
        np.testing.assert_array_equal(
            array_at(root, "0/time")[:], data.time.values.astype("datetime64[ms]").astype(np.int64)
        )
    np.testing.assert_array_equal(chronozarr.open_store(store).to_xarray().values, values)
    after = {str(p.relative_to(store)): p.read_bytes() for p in store.rglob("*") if p.is_file()}
    changed = {key for key, contents in after.items() if before.get(key) != contents}
    assert report.objects_written == len(changed)
    assert report.bytes_written == sum(len(after[key]) for key in changed)
    # Identical bytes and timestamps must keep old objects, including coordinates and old chunks.
    for key in before.keys() - changed:
        assert (store / key).stat().st_ino == old_inodes[key]


def test_equal_timestamps_publish_same_size_changed_binary_time_coordinate(tmp_path, monkeypatch):
    values = (100 + np.arange(154 * 4, dtype=np.uint16)).reshape(154, 1, 2, 2)
    times = np.datetime64("2024-01-01", "ms") + np.arange(154) * np.timedelta64(1, "h")
    data = make_da(values, ["signal"]).assign_coords(time=times)
    store = tmp_path / "store"
    chronozarr.encode(
        data.isel(time=slice(153)), store, n_lods=1, chunk_size=16, nodata=None, workers=1
    )
    coordinate = store / "0/time/c/0"
    before = coordinate.read_bytes()
    stamp = coordinate.stat().st_mtime_ns
    module = import_module("chronozarr.append")
    write = module._write
    rewritten = []

    def write_with_tied_binary_coordinate(target, *args, **kwargs):
        write(target, *args, **kwargs)
        path = target.path / "0/time/c/0"
        rewritten.append(path.read_bytes())
        assert len(rewritten[0]) == len(before), "fixture must exercise a compressed-size tie"
        assert rewritten[0] != before
        os.utime(path, ns=(stamp, stamp))

    monkeypatch.setattr(module, "_write", write_with_tied_binary_coordinate)
    chronozarr.append(store, data.isel(time=slice(153, 154)), workers=1)
    # No JSON metadata is forced to tie here: assert publication of the binary object itself.
    assert coordinate.read_bytes() == rewritten[0]
    assert chronozarr.validate(store) == []
    for consolidated in (False, True):
        root = zarr.open_group(store, mode="r", use_consolidated=consolidated)
        np.testing.assert_array_equal(array_at(root, "0/time")[:], times.astype(np.int64))
        np.testing.assert_array_equal(array_at(root, "0/data")[:], values)


@pytest.mark.parametrize("key", ["0/data/zarr.json", "0/time/c/0", "0/data/c/0/0/0/0"])
def test_same_file_bytes_streams_and_does_not_cache_timestamp_ties(tmp_path, monkeypatch, key):
    left, right = tmp_path / "published" / key, tmp_path / "working" / key
    left.parent.mkdir(parents=True)
    right.parent.mkdir(parents=True)
    contents = b"\x00\xff\x10\x80" * (512 * 1024) + b"tail"
    left.write_bytes(contents)
    right.write_bytes(contents)
    stamp = left.stat().st_mtime_ns
    os.utime(right, ns=(stamp, stamp))
    module = import_module("chronozarr.append")
    opening = Path.open
    reads = []

    class TrackedRead:
        def __init__(self, file):
            self.file = file

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return self.file.__exit__(*args)

        def read(self, size=-1):
            assert 0 < size <= 1024 * 1024, "comparison reads stay bounded even for large shards"
            result = self.file.read(size)
            reads.append(len(result))
            return result

    def tracked_open(path, mode="r", *args, **kwargs):
        file = opening(path, mode, *args, **kwargs)
        return TrackedRead(file) if mode == "rb" and path in (left, right) else file

    monkeypatch.setattr(Path, "open", tracked_open)
    assert module._same_file_bytes(left, right)
    right.write_bytes(contents[:-1] + b"X")
    os.utime(right, ns=(stamp, stamp))
    assert left.stat().st_size == right.stat().st_size
    assert left.stat().st_mtime_ns == right.stat().st_mtime_ns
    assert not module._same_file_bytes(left, right)
    right.write_bytes(contents)
    os.utime(right, ns=(stamp, stamp))
    assert module._same_file_bytes(left, right)
    assert max(reads) == 1024 * 1024
