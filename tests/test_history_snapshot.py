"""Exact native history snapshots and safe updates to their ordinary source."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest
import zarr
from click.testing import CliRunner

import chronozarr
from chronozarr import schema
from chronozarr.cli import main
from chronozarr.history import prepare_history
from tests.narrow import array_at
from tests.synthetic import make_da

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("dtype", ["uint8", "uint16", "int16", "float32"])
def test_snapshot_preserves_canonical_values_and_planes(tmp_path, dtype):
    source = tmp_path / "source"
    snapshot = tmp_path / "generation"
    data = np.zeros((2, 2, 35, 69), dtype=dtype)
    data[:, :, 34, 68] = [[108, 71], [57, 112]]
    if dtype == "float32":
        data[0, 1, 34, 66] = -0.0
    if dtype == "int16":
        data[1, 1, 34, 68] = -131
    mask = np.ones((2, 35, 69), dtype=np.uint8)
    mask[1, 34, 68] = 0
    coverage = 3 * mask
    chronozarr.encode(
        make_da(data),
        source,
        mask=mask,
        coverage=coverage,
        chunk_size=64,
        codec="blosc-zstd-shuffle",
    )
    if dtype == "float32":
        source_data = array_at(zarr.open_group(source, mode="r+"), "0/data")
        source_data[0, 1, 34, 67:68] = np.array([0x7F800001], dtype=np.uint32).view(np.float32)
    before = (source / "zarr.json").read_bytes()
    digest = prepare_history(source, snapshot)
    store = snapshot / "store.zarr"
    assert schema.validate(store) == []
    assert (source / "zarr.json").read_bytes() == before

    canonical = zarr.open_group(store, mode="r")
    native = array_at(canonical, "0/data")
    assert native.shards == (1, 2, 64, 64)
    assert native.chunks == (1, 1, 32, 32)
    original = zarr.open_group(source, mode="r")
    assert np.asarray(native[:]).tobytes() == np.asarray(array_at(original, "0/data")[:]).tobytes()
    for name in ("mask", "coverage"):
        np.testing.assert_array_equal(
            array_at(canonical, f"0/{name}")[:], array_at(original, f"0/{name}")[:]
        )
    manifest = (snapshot / "history" / "manifest.json").read_bytes()
    assert hashlib.sha256(manifest).hexdigest() == digest
    root_digest = hashlib.sha256((store / "zarr.json").read_bytes()).hexdigest()
    assert json.loads(manifest)["root"] == root_digest


def test_correction_and_append_publish_a_new_snapshot(tmp_path):
    source = tmp_path / "source"
    old = tmp_path / "old"
    new = tmp_path / "new"
    data = np.full((2, 1, 5, 7), 23, dtype=np.uint16)
    chronozarr.encode(make_da(data), source, chunk_size=32)
    old_digest = prepare_history(source, old)
    old_store = old / "store.zarr"
    root = zarr.open_group(source, mode="r+")
    array_at(root, "0/data")[0, 0, 0, 0] = 55
    date = np.array(["2040-01-01"], dtype="datetime64[ms]")
    extra = make_da(data[:1] + 99).assign_coords(time=date)
    with pytest.raises(ValueError, match="source store"):
        chronozarr.append(old_store, extra)
    chronozarr.append(source, extra)
    new_digest = prepare_history(source, new)
    assert new_digest != old_digest
    with pytest.raises(FileExistsError, match=r"new (snapshot )?path"):
        prepare_history(source, old)
    old_data = array_at(zarr.open_group(old_store, mode="r"), "0/data")
    assert np.asarray(old_data[:, 0, 0, 0]).tolist() == [23, 23]
    new_store = new / "store.zarr"
    new_data = array_at(zarr.open_group(new_store, mode="r"), "0/data")
    assert np.asarray(new_data[:, 0, 0, 0]).tolist() == [55, 23, 122]
    assert schema.validate(new_store) == []
    old_manifest = (old / "history" / "manifest.json").read_bytes()
    assert hashlib.sha256(old_manifest).hexdigest() == old_digest


def test_prepare_history_cli_prints_the_manifest_pin(tmp_path):
    source = tmp_path / "source"
    output = tmp_path / "output"
    chronozarr.encode(make_da(np.zeros((1, 1, 5, 7), dtype=np.uint8)), source, chunk_size=32)
    result = CliRunner().invoke(main, ["prepare-history", str(source), str(output)])
    assert result.exit_code == 0, result.output
    assert str(output / "store.zarr") in result.output
    digest = hashlib.sha256((output / "history" / "manifest.json").read_bytes()).hexdigest()
    assert digest in result.output
