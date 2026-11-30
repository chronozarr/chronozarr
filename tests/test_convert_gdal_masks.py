"""Real GDAL band-mask semantics survive conversion into a shared validity plane."""

from __future__ import annotations

import hashlib

import numpy as np
import pytest

import chronozarr
from chronozarr.convert import CogManifestSource, convert, plan_conversion

pytestmark = pytest.mark.unit

rasterio = pytest.importorskip("rasterio")
from rasterio.enums import ColorInterp, MaskFlags  # noqa: E402
from rasterio.transform import from_origin  # noqa: E402


def source_values():
    values = np.stack([np.full((4, 4), 100, np.uint16), np.full((4, 4), 200, np.uint16)])
    values[0, 0, 0], values[1, 0, 1] = 123, 234
    values[0, 1, 0], values[:, 1, 1], values[1, 1, 2] = 0, 0, 0
    values[0, 1, 3] = 777
    return values


def write_source(path, values, *, nodata=None, descriptions=None, colorinterp=None):
    profile = {
        "driver": "GTiff",
        "width": 4,
        "height": 4,
        "count": len(values),
        "dtype": values.dtype,
        "crs": "EPSG:32611",
        "transform": from_origin(500000, 4100000, 10, 10),
        "nodata": nodata,
    }
    with rasterio.open(path, "w", **profile) as target:
        target.write(values)
        if descriptions is not None:
            target.descriptions = descriptions
        if colorinterp is not None:
            target.colorinterp = colorinterp
    return profile


def write_band_masks(path, profile, masked_bands):
    # GDAL's external .msk layout: one uint8 band per source band. A missing
    # INTERNAL_MASK_FLAGS tag leaves that source band's implicit nodata mask in use.
    masks = np.full((profile["count"], 4, 4), 255, np.uint8)
    for band in masked_bands:
        masks[band - 1, 0, band - 1] = 0
    with rasterio.open(
        str(path) + ".msk", "w", **{**profile, "dtype": "uint8", "nodata": None}
    ) as target:
        target.write(masks)
        target.update_tags(**{f"INTERNAL_MASK_FLAGS_{band}": "0" for band in masked_bands})
    return masks


def assert_output(path, values, expected):
    store = chronozarr.open_store(path)
    np.testing.assert_array_equal(store.read(0), values)
    np.testing.assert_array_equal(store.read_mask(0), expected)
    np.testing.assert_array_equal(
        np.isnan(store.physical(0)), np.broadcast_to(~expected, values.shape)
    )
    assert chronozarr.validate(path) == []


@pytest.mark.parametrize("masked_bands", [(1, 2), (1,)])
@pytest.mark.parametrize("declared_nodata", [None, 0])
@pytest.mark.parametrize("nodata", ["auto", None, 777])
def test_per_band_masks_are_combined_without_changing_stored_values(
    tmp_path, masked_bands, declared_nodata, nodata
):
    values = source_values()
    source = tmp_path / "signal_2024-01-01.tif"
    profile = write_source(source, values, nodata=declared_nodata)
    masks = write_band_masks(source, profile, masked_bands)
    with rasterio.open(source) as opened:
        for band in masked_bands:
            assert opened.mask_flag_enums[band - 1] == []
            np.testing.assert_array_equal(opened.read_masks(band), masks[band - 1])
        if declared_nodata is not None and 2 not in masked_bands:
            assert opened.mask_flag_enums[1] == [MaskFlags.nodata]
    expected = (masks[np.array(masked_bands) - 1] != 0).all(axis=0)
    if nodata == "auto" and declared_nodata is not None:
        for band in (1, 2):
            if band not in masked_bands:
                expected &= values[band - 1] != declared_nodata
    elif nodata is not None and nodata != "auto":
        expected &= (values != nodata).all(axis=0)
    plan = plan_conversion(source, sample=False, nodata=nodata, chunk_size=16, n_lods=1)
    assert plan.source.info.mask
    assert ".msk sidecar" in plan.source.info.validity
    target = tmp_path / "store"
    convert(source, target, nodata=nodata, chunk_size=16, n_lods=1)
    assert_output(target, values, expected)


@pytest.mark.parametrize("nodata", ["auto", None, 777])
def test_dataset_mask_still_overrides_declared_nodata_and_keeps_explicit_overrides(
    tmp_path, nodata
):
    values = source_values()
    source = tmp_path / "dataset_2024-01-01.tif"
    write_source(source, values, nodata=0)
    expected = np.ones((4, 4), dtype=bool)
    expected[0, :2] = False
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=False), rasterio.open(source, "r+") as opened:
        opened.write_mask(expected.astype(np.uint8) * 255)
    with rasterio.open(source) as opened:
        assert all(MaskFlags.per_dataset in flags for flags in opened.mask_flag_enums)
    if nodata == 777:
        expected &= (values != 777).all(axis=0)
    target = tmp_path / "store"
    convert(source, target, nodata=nodata, chunk_size=16, n_lods=1)
    assert_output(target, values, expected)


def test_alpha_remains_authoritative_when_band_masks_are_also_present(tmp_path):
    values = np.full((3, 4, 4), 120, np.uint8)
    values[:, 1, 1] = 0
    alpha = np.full((1, 4, 4), 255, np.uint8)
    alpha[0, 2, 2] = 0
    source = tmp_path / "rgba_2024-01-01.tif"
    profile = write_source(
        source,
        np.concatenate([values, alpha]),
        colorinterp=(
            ColorInterp.red,
            ColorInterp.green,
            ColorInterp.blue,
            ColorInterp.alpha,
        ),
    )
    write_band_masks(source, profile, (1, 2, 3))
    target = tmp_path / "store"
    convert(source, target, chunk_size=16, n_lods=1)
    assert_output(target, values, alpha[0] != 0)


def test_bands_are_dates_use_only_the_selected_bands_mask(tmp_path):
    values = source_values()
    source = tmp_path / "dates.tif"
    profile = write_source(source, values, descriptions=("2024-01-01_signal", "2024-01-02_signal"))
    masks = write_band_masks(source, profile, (1, 2))
    target = tmp_path / "store"
    convert(source, target, bands_are_dates=True, nodata=None, chunk_size=16, n_lods=1)
    store = chronozarr.open_store(target)
    assert len(store.times) == 2
    for t in (0, 1):
        np.testing.assert_array_equal(store.read(t)[0], values[t])
        np.testing.assert_array_equal(store.read_mask(t), masks[t] != 0)
    assert chronozarr.validate(target) == []


@pytest.mark.parametrize("masked", [True, False])
def test_prior_mask_stages_are_refused_but_unmasked_stages_still_resume(
    tmp_path, monkeypatch, masked
):
    values = np.full((2, 4, 4), 100, np.uint16)
    values[1] = 200
    values[0, 0, 0] = 123
    values[1, 0, 1] = 234
    sources = tmp_path / "inputs"
    sources.mkdir()
    for month in (1, 2):
        source = sources / f"signal_2024-{month:02d}-01.tif"
        profile = write_source(source, values)
        if masked and month == 1:
            with (
                rasterio.Env(GDAL_TIFF_INTERNAL_MASK=False),
                rasterio.open(source, "r+") as opened,
            ):
                opened.write_mask(np.full((4, 4), 255, np.uint8))
        elif masked:
            write_band_masks(source, profile, (1, 2))

    # Exercise an earlier writer's fingerprint and per-dataset-only mask rule.
    # Keeping the first date dataset-masked makes the old overall mask/validity
    # fields agree even though it staged the second date's pixels as all-valid.
    fingerprint = CogManifestSource.fingerprint
    declared_valid = CogManifestSource._declared_valid

    def legacy_fingerprint(self):
        result = fingerprint(self)
        result.pop("mask_validity", None)
        return result

    def legacy_valid(self, source, header, window):
        dataset_mask = any(
            MaskFlags.per_dataset in source.mask_flag_enums[band - 1]
            for band in header.data_indexes
        )
        if (
            header.alpha is not None
            or dataset_mask
            or (self._auto_nodata and any(value is not None for value in header.nodata))
        ):
            return declared_valid(self, source, header, window)
        (top, bottom), (left, right) = window
        return np.ones((bottom - top, right - left), dtype=bool)

    def stop(done, total):
        if done == total:
            raise RuntimeError("stopped after legacy staging")

    target, work = tmp_path / "store", tmp_path / "work"
    with monkeypatch.context() as legacy:
        legacy.setattr(CogManifestSource, "fingerprint", legacy_fingerprint)
        legacy.setattr(CogManifestSource, "_declared_valid", legacy_valid)
        with pytest.raises(RuntimeError, match="stopped after legacy staging"):
            convert(
                sources,
                target,
                work_dir=work,
                progress=stop,
                chunk_size=16,
                n_lods=1,
                read_ahead=1,
            )
    if masked:
        assert np.load(work / "m000001.npy").all(), "the old second mask was all-valid"
        before = {
            path.name: hashlib.sha256(path.read_bytes()).hexdigest()
            for path in work.iterdir()
            if path.is_file()
        }
        with pytest.raises(ValueError, match="staged for a different input or options"):
            convert(
                sources, target, work_dir=work, resume=True, chunk_size=16, n_lods=1, read_ahead=1
            )
        assert not target.exists()
        assert before == {
            path.name: hashlib.sha256(path.read_bytes()).hexdigest()
            for path in work.iterdir()
            if path.is_file()
        }, "refusing stale stages preserves them for inspection"
        fresh = tmp_path / "fresh"
        convert(sources, fresh, chunk_size=16, n_lods=1, read_ahead=1)
        assert np.isnan(chronozarr.open_store(fresh).physical(1)[0, 0, 0])
    else:
        report = convert(
            sources, target, work_dir=work, resume=True, chunk_size=16, n_lods=1, read_ahead=1
        )
        assert (report.n_reused, report.n_staged) == (2, 0)
        np.testing.assert_array_equal(chronozarr.open_store(target).read(1), values)
