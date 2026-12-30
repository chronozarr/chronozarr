"""Exact overview packets, including edges, aux planes, and source generations."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest
import zarr
from click.testing import CliRunner
from numcodecs import Zstd

import chronozarr
from chronozarr.cli import main
from chronozarr.history import prepare_overview_history
from tests.narrow import array_at
from tests.synthetic import make_da

pytestmark = pytest.mark.unit


def _read_object(index, ref):
    digest, length = ref
    body = (index / "objects" / digest).read_bytes()
    assert len(body) == length
    assert hashlib.sha256(body).hexdigest() == digest
    return body


def _packet(index, lod, page, block):
    manifest = json.loads((index / "manifest.json").read_bytes())
    tile = json.loads(_read_object(index, manifest["levels"][str(lod)]["tiles"]["0/0"]))
    assert tile["tile"] == [lod, 0, 0]
    directory = json.loads(_read_object(index, tile["pages"][page]))
    return Zstd().decode(_read_object(index, directory["blocks"][block]))


@pytest.mark.parametrize("dtype", ["uint8", "uint16", "int16", "float32"])
def test_stored_overview_edge_and_last_date_page_are_exact(tmp_path, dtype):
    source = tmp_path / "source"
    index = tmp_path / "index"
    data = np.zeros((17, 2, 69, 131), dtype=dtype)
    data[:, :, 64:, 128:] = 17
    mask = np.ones((17, 69, 131), dtype=np.uint8)
    mask[-1, 68, 130] = 0
    coverage = mask * 3
    chronozarr.encode(make_da(data), source, mask=mask, coverage=coverage, chunk_size=64, n_lods=2)
    group = zarr.open_group(source, mode="r+")
    overview = array_at(group, "1/data")
    if dtype == "float32":
        overview[16, 0, 34, 64:66] = np.array([0x80000000, 0x7F800007], dtype="<u4").view("<f4")
    before = (source / "zarr.json").read_bytes()
    digest = prepare_overview_history(
        source, index, store_url="https://example.test/store/a", levels=[1]
    )
    manifest = (index / "manifest.json").read_bytes()
    assert hashlib.sha256(manifest).hexdigest() == digest
    assert json.loads(manifest)["root"] == hashlib.sha256(before).hexdigest()
    assert (source / "zarr.json").read_bytes() == before

    # The bottom-right block is three rows by two columns and the final page holds one date.
    key = (slice(16, 17), ..., slice(32, 35), slice(64, 66))
    expected = b"".join(
        np.asarray(array_at(group, f"1/{name}")[key]).tobytes()
        for name in ("data", "mask", "coverage")
    )
    assert _packet(index, 1, 1, 5) == expected


def test_corrected_and_appended_views_have_separate_index_generations(tmp_path):
    source = tmp_path / "source"
    old, corrected, appended = (tmp_path / name for name in ("a", "b", "c"))
    data = np.full((2, 1, 35, 35), 23, dtype=np.uint16)
    chronozarr.encode(make_da(data), source, chunk_size=32, n_lods=2)
    root = (source / "zarr.json").read_bytes()
    old_url = "https://example.test/store/a/"
    old_digest = prepare_overview_history(source, old, store_url=old_url)
    old_packet = _packet(old, 1, 0, 0)
    array_at(zarr.open_group(source, mode="r+"), "1/data")[0, 0, 0, 0] = 51
    assert (source / "zarr.json").read_bytes() == root
    result = CliRunner().invoke(
        main,
        [
            "prepare-overview-history",
            str(source),
            str(corrected),
            "--store-url",
            "https://example.test/store/b/",
            "--level",
            "1",
        ],
    )
    assert result.exit_code == 0, result.output
    new_manifest = (corrected / "manifest.json").read_bytes()
    assert hashlib.sha256(new_manifest).hexdigest() in result.output
    assert json.loads(new_manifest)["storeUrl"] == "https://example.test/store/b/"
    assert np.frombuffer(_packet(corrected, 1, 0, 0), dtype="<u2")[0] == 51

    extra = make_da(data[:1] + 5).assign_coords(
        time=np.array(["2040-01-01"], dtype="datetime64[ms]")
    )
    chronozarr.append(source, extra)
    prepare_overview_history(source, appended, store_url="https://example.test/store/c/")
    assert json.loads((appended / "manifest.json").read_bytes())["levels"]["1"]["shape"][0] == 3
    assert np.frombuffer(_packet(appended, 1, 0, 0), dtype="<u2")[-1] == 28
    assert hashlib.sha256((old / "manifest.json").read_bytes()).hexdigest() == old_digest
    assert _packet(old, 1, 0, 0) == old_packet
    with pytest.raises(FileExistsError, match="stores are immutable"):
        prepare_overview_history(source, old, store_url=old_url)
