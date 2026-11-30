"""UTC export instants do not depend on stored timestamp precision."""

import pytest

from chronozarr.export import select_times

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("fraction", ["", ".000"])
@pytest.mark.parametrize("separator", ["T", " "])
def test_utc_hour_and_minute_select_exact_instants(fraction, separator):
    times = [
        f"2024-03-01T{clock}{fraction}Z"
        for clock in ("12:00:00", "12:30:00", "12:30:30", "13:00:00")
    ]
    start = f"2024-03-01{separator}12Z"
    end = f"2024-03-01{separator}12:30Z"
    assert select_times([start], times) == [0]
    assert select_times([end], times) == [1]
    assert select_times([f"{start}..{end}"], times) == [0, 1]
    # A selector without Z still denotes its whole written period.
    assert select_times([end.removesuffix("Z")], times) == [1, 2]
