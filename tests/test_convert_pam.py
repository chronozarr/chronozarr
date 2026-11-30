"""Local TIFF PAM metadata is independent of external-mask presence."""

from pathlib import Path

import numpy as np
import pytest

import chronozarr
from chronozarr.convert import convert, plan_conversion
from tests.synthetic import CRS, TRANSFORM

pytestmark = pytest.mark.unit
rasterio = pytest.importorskip("rasterio")


def write_source(folder: Path, month: int, *, embedded_scale: bool, mask: bool) -> Path:
    path = folder / f"source_2024-{month:02d}-01.tif"
    values = np.full((1, 4, 4), month * 1000, dtype="uint16")
    values[0, 0, 0] = 0
    with (
        rasterio.Env(GDAL_TIFF_INTERNAL_MASK=False),
        rasterio.open(
            path,
            "w",
            driver="GTiff",
            count=1,
            height=4,
            width=4,
            dtype="uint16",
            crs=CRS,
            transform=rasterio.Affine(*TRANSFORM),
        ) as dst,
    ):
        dst.write(values)
        if embedded_scale:
            dst.scales = [0.0001]
        if mask:
            valid = np.full((4, 4), 255, dtype="uint8")
            valid[0, 0] = 0
            dst.write_mask(valid)
    Path(f"{path}.aux.xml").write_text(
        '<PAMDataset><PAMRasterBand band="1"><NoDataValue>0</NoDataValue>'
        "<Scale>0.0001</Scale><Offset>0</Offset></PAMRasterBand></PAMDataset>"
    )
    return path


@pytest.mark.parametrize("embedded_scale", [False, True])
@pytest.mark.parametrize("mask_months", [(), (1,), (2,), (1, 2)])
def test_pam_scale_and_nodata_apply_with_every_mask_combination(
    tmp_path, embedded_scale, mask_months
):
    folder = tmp_path / "inputs"
    folder.mkdir()
    paths = [
        write_source(folder, month, embedded_scale=embedded_scale, mask=month in mask_months)
        for month in (1, 2)
    ]
    plan = plan_conversion(folder, chunk_size=16, n_lods=1)
    files = plan.source.fingerprint()["local_files"]
    assert all(f"{path}.aux.xml" in files for path in paths)
    target = tmp_path / "store"
    convert(folder, target, chunk_size=16, n_lods=1)
    store = chronozarr.open_store(target)
    for t in range(2):
        physical = store.physical(t)[0]
        assert np.isnan(physical[0, 0])
        np.testing.assert_allclose(physical[1:, :], (t + 1) * 0.1)
    assert chronozarr.validate(target) == []


@pytest.mark.parametrize("mutation", ["added", "changed", "removed"])
def test_pam_mutation_after_planning_refuses_conversion(tmp_path, mutation):
    folder = tmp_path / "inputs"
    folder.mkdir()
    path = write_source(folder, 1, embedded_scale=True, mask=False)
    pam = Path(f"{path}.aux.xml")
    if mutation == "added":
        # Keep the fixture in the evidence directory without making it a GDAL sidecar.
        pam.rename(folder / "saved-pam.xml")
    target = tmp_path / "store"

    def change_pam(_):
        if mutation == "removed":
            pam.rename(folder / "removed-pam.xml")
            return
        pam.write_text(
            '<PAMDataset><PAMRasterBand band="1"><NoDataValue>1000</NoDataValue>'
            "</PAMRasterBand></PAMDataset>"
        )

    with pytest.raises(ValueError, match="source file changed during conversion"):
        convert(folder, target, chunk_size=16, n_lods=1, on_plan=change_pam)
    assert not target.exists()
