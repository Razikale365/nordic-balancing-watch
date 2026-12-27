"""Tests for scripts/check_data.py: the fixture passes, broken variants fail."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "check_data.py"
FIXTURE = ROOT / "tests" / "fixtures" / "data"


def run_check(directory):
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(directory)],
        capture_output=True, text=True,
    )


def make_dir(tmp_path, summary=None, revisions=None):
    d = tmp_path / "data"
    d.mkdir()
    s = json.loads((FIXTURE / "summary.json").read_text(encoding="utf-8"))
    r = json.loads((FIXTURE / "revisions.json").read_text(encoding="utf-8"))
    if summary:
        summary(s)
    if revisions:
        revisions(r)
    (d / "summary.json").write_text(json.dumps(s), encoding="utf-8")
    (d / "revisions.json").write_text(json.dumps(r), encoding="utf-8")
    return d


def test_fixture_passes():
    res = run_check(FIXTURE)
    assert res.returncode == 0, res.stderr


def test_wrong_schema_fails(tmp_path):
    def breakit(s):
        s["schema"] = 2
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "schema" in res.stderr


def test_bad_timestamp_fails(tmp_path):
    def breakit(s):
        s["generated_at"] = "2026-10-24 19:00:00"  # no T, no Z
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "generated_at" in res.stderr


def test_bad_latest_price_fails(tmp_path):
    def breakit(s):
        s["now"][0]["price"] = "48.12"
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "now[0]: price" in res.stderr


def test_bad_currency_recalculation_count_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["currency_recalculations"] = -1
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "currency_recalculations" in res.stderr


def test_bad_completion_count_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["completions"] = -1
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "completions" in res.stderr


def test_bad_daily_completion_count_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["daily"][0]["completions"] = 2.5
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "completions" in res.stderr


def test_bad_completions_7d_fails(tmp_path):
    def breakit(s):
        s["completions_7d"] = {"zone_intervals": 315, "market_intervals": "63"}
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "completions_7d.market_intervals" in res.stderr


def test_completions_7d_must_be_an_object(tmp_path):
    def breakit(s):
        s["completions_7d"] = 63
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "completions_7d must be an object" in res.stderr


def test_bad_completion_lag_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["completion_lag_p50_h"] = "18"
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "completion_lag_p50_h" in res.stderr


def test_late_and_delivery_start_fields_pass(tmp_path):
    def change(s):
        last7 = s["groups"][0]["last7"]
        last7["late"] = 3
        last7["late_max_h"] = 84.8
        last7["from_start_p50"] = -540.0
        last7["from_start_p95"] = 121.5
        last7["seen_after_start"] = 112
        other = s["groups"][1]["last7"]
        other["late"] = 0
        other["late_max_h"] = None
        other["from_start_p50"] = None
        other["from_start_p95"] = None
        other["seen_after_start"] = 0
    res = run_check(make_dir(tmp_path, summary=change))
    assert res.returncode == 0, res.stderr


def test_revisions_after_delivery_accepts_a_count_or_null(tmp_path):
    def change(s):
        s["groups"][0]["last7"]["revisions_after_delivery"] = 4
        s["groups"][1]["last7"]["revisions_after_delivery"] = None
    res = run_check(make_dir(tmp_path, summary=change))
    assert res.returncode == 0, res.stderr


def test_bad_revisions_after_delivery_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["revisions_after_delivery"] = -1
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "revisions_after_delivery" in res.stderr


def test_filled_and_unresolved_entries_pass_with_a_numeric_new_price(tmp_path):
    def change(r):
        r["revisions"][0]["kind"] = "filled"
        r["revisions"][1]["kind"] = "unresolved"
    def counts(s):
        s["groups"][0]["last7"]["filled"] = 4
        s["groups"][0]["last7"]["unresolved"] = 0
    res = run_check(make_dir(tmp_path, summary=counts, revisions=change))
    assert res.returncode == 0, res.stderr


def test_a_filled_entry_without_a_new_price_fails(tmp_path):
    def breakit(r):
        r["revisions"][0]["kind"] = "filled"
        r["revisions"][0]["new"] = None
    res = run_check(make_dir(tmp_path, revisions=breakit))
    assert res.returncode != 0
    assert "filled entries must have a numeric new" in res.stderr


def test_others_on_a_judged_entry_pass(tmp_path):
    def change(r):
        r["revisions"][0]["kind"] = "filled"
        r["revisions"][0]["others"] = [{"source": "entsoe", "value": 1.5}]
        r["revisions"][1]["kind"] = "unresolved"
        r["revisions"][1]["others"] = []
    res = run_check(make_dir(tmp_path, revisions=change))
    assert res.returncode == 0, res.stderr


def test_bad_others_fail(tmp_path):
    for bad in ("entsoe", [{"source": "nobody", "value": 1.5}], [{"source": "entsoe", "value": "1.5"}], [["entsoe", 1.5]]):
        def breakit(r, bad=bad):
            r["revisions"][0]["others"] = bad
        d = tmp_path / str(abs(hash(str(bad))))
        d.mkdir()
        res = run_check(make_dir(d, revisions=breakit))
        assert res.returncode != 0, bad
        assert "others must be a list" in res.stderr


def test_bad_late_count_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["late"] = -1
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "last7.late must be a non-negative integer" in res.stderr


def test_bad_delivery_start_fields_fail(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["from_start_p50"] = "-540"
        s["groups"][0]["last7"]["seen_after_start"] = 1.5
        s["groups"][0]["last7"]["late_max_h"] = "84.8"
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    for name in ("from_start_p50", "seen_after_start", "late_max_h"):
        assert name in res.stderr


def test_the_new_completion_fields_pass(tmp_path):
    def change(s):
        s["groups"][0]["last7"]["completions"] = 12
        s["groups"][0]["last7"]["completion_lag_p50_h"] = 18.0
        s["groups"][0]["last7"]["completion_lag_max_h"] = None
        s["groups"][0]["daily"][0]["completions"] = 4
        s["completions_7d"] = {"zone_intervals": 315, "market_intervals": 63}
    res = run_check(make_dir(tmp_path, summary=change))
    assert res.returncode == 0, res.stderr


def test_bad_max_start_fails(tmp_path):
    def breakit(s):
        s["groups"][0]["last7"]["max_start"] = "2026-10-22 13:00"
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "max_start" in res.stderr


def test_null_max_start_passes(tmp_path):
    def change(s):
        s["groups"][0]["last7"]["max_start"] = None
    res = run_check(make_dir(tmp_path, summary=change))
    assert res.returncode == 0, res.stderr


def test_bad_http_counts_fail(tmp_path):
    def breakit(s):
        s["http_24h"][0]["non_200"] = -1
        s["http_24h"][1]["retry_sleep_s"] = "4"
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "http_24h[0]: non_200" in res.stderr and "http_24h[1]: retry_sleep_s" in res.stderr


def test_http_counts_must_be_a_list(tmp_path):
    def breakit(s):
        s["http_24h"] = {"esett": 1}
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0
    assert "http_24h must be a list" in res.stderr


def test_bad_kept_fails(tmp_path):
    def breakit(r):
        r["kept"]["other"] = -1
        r["kept"]["imbalance_total"] = 2.5
        r["kept"]["other_since"] = "yesterday"
    res = run_check(make_dir(tmp_path, revisions=breakit))
    assert res.returncode != 0
    assert "kept.other must" in res.stderr and "kept.imbalance_total" in res.stderr and "kept.other_since" in res.stderr


def test_kept_with_no_reserve_changes_passes(tmp_path):
    def change(r):
        r["kept"].update({"other": 0, "other_total": 0, "other_since": None})
    res = run_check(make_dir(tmp_path, revisions=change))
    assert res.returncode == 0, res.stderr


def test_missing_required_key_fails(tmp_path):
    def breakit(r):
        del r["revisions"][0]["revised_at"]
    res = run_check(make_dir(tmp_path, revisions=breakit))
    assert res.returncode != 0
    assert "revised_at" in res.stderr


def test_completed_kind_passes(tmp_path):
    def change(r):
        r["revisions"][1]["kind"] = "completed"
    res = run_check(make_dir(tmp_path, revisions=change))
    assert res.returncode == 0, res.stderr


def test_completed_kind_needs_a_numeric_new(tmp_path):
    def breakit(r):
        r["revisions"][1]["kind"] = "completed"
        r["revisions"][1]["new"] = None
    res = run_check(make_dir(tmp_path, revisions=breakit))
    assert res.returncode != 0
    assert "completed entries must have a numeric new" in res.stderr


def test_an_unknown_kind_fails(tmp_path):
    def breakit(r):
        r["revisions"][0]["kind"] = "corrected"
    res = run_check(make_dir(tmp_path, revisions=breakit))
    assert res.returncode != 0
    assert "kind" in res.stderr


def test_missing_file_fails(tmp_path):
    d = tmp_path / "empty"
    d.mkdir()
    res = run_check(d)
    assert res.returncode != 0
    assert "missing" in res.stderr


def zone_dir(tmp_path, change, name="zone-SE3.json"):
    d = tmp_path / "zones"
    shutil.copytree(FIXTURE, d)
    z = json.loads((FIXTURE / "zone-SE3.json").read_text(encoding="utf-8"))
    change(z)
    (d / "zone-SE3.json").unlink()
    (d / name).write_text(json.dumps(z), encoding="utf-8")
    return d


def test_zone_lists_of_different_lengths_fail(tmp_path):
    res = run_check(zone_dir(tmp_path, lambda z: z["direction"].pop()))
    assert res.returncode != 0
    assert "same length" in res.stderr


def test_zone_text_in_a_price_list_fails(tmp_path):
    def breakit(z):
        z["series"]["esett"][-2] = "<img src=x>"
    res = run_check(zone_dir(tmp_path, breakit))
    assert res.returncode != 0
    assert "series.esett" in res.stderr


def test_zone_revision_outside_the_grid_or_source_fails(tmp_path):
    def breakit(z):
        z["revisions"] = [[len(z["direction"]), "esett", 1.0, "2026-10-24T17:45:00Z"], [0, "svk", 1.0, "2026-10-24T17:45:00Z"]]
    res = run_check(zone_dir(tmp_path, breakit))
    assert res.returncode != 0
    assert "revisions[0]" in res.stderr and "revisions[1]" in res.stderr


def test_zone_file_must_match_its_name(tmp_path):
    res = run_check(zone_dir(tmp_path, lambda z: None, name="zone-SE4.json"))
    assert res.returncode != 0
    assert "zone must be 'SE4'" in res.stderr


def test_withdrawal_kinds_on_withdrawn_entries_pass(tmp_path):
    def change(r):
        for rev, kind in zip(r["revisions"][:2], ("removed", "blanked")):
            rev["kind"] = "withdrawn"
            rev["new"] = None
            rev["withdrawal"] = kind
    res = run_check(make_dir(tmp_path, revisions=change, summary=lambda s: s["groups"][0]["last7"].update(withdrawn=2)))
    assert res.returncode == 0, res.stderr


def test_bad_withdrawal_fails(tmp_path):
    cases = [("withdrawn", "gone"), ("withdrawn", True), ("changed", "removed")]
    for n, (kind, bad) in enumerate(cases):
        def breakit(r, kind=kind, bad=bad):
            r["revisions"][0]["kind"] = kind
            r["revisions"][0]["new"] = None if kind == "withdrawn" else 1.0
            r["revisions"][0]["withdrawal"] = bad
        d = tmp_path / f"w{n}"
        d.mkdir()
        res = run_check(make_dir(d, revisions=breakit))
        assert res.returncode != 0, (kind, bad)
        assert "withdrawal must be" in res.stderr


def test_unconfirmed_zeros_on_a_zone_pass(tmp_path):
    def change(z):
        z["series"]["esett"][3] = 0
        z["series"]["esett"][7] = 0.0
        z["unconfirmed_zeros"] = [3, 7]
    res = run_check(zone_dir(tmp_path, change))
    assert res.returncode == 0, res.stderr


def test_empty_unconfirmed_zeros_pass(tmp_path):
    res = run_check(zone_dir(tmp_path, lambda z: z.update(unconfirmed_zeros=[])))
    assert res.returncode == 0, res.stderr


def test_bad_unconfirmed_zeros_fail(tmp_path):
    def zeros(z):
        z["series"]["esett"][3] = 0
        z["series"]["esett"][7] = 0
    cases = ["3", [3, "7"], [7, 3], [3, 3], [-1], [672], [True], [3, 8], [0]]
    for n, bad in enumerate(cases):
        def breakit(z, bad=bad):
            zeros(z)
            z["unconfirmed_zeros"] = bad
        d = tmp_path / f"z{n}"
        d.mkdir()
        res = run_check(zone_dir(d, breakit))
        assert res.returncode != 0, bad
        assert "unconfirmed_zeros must" in res.stderr


def test_withheld_last_end_on_a_zone_passes(tmp_path):
    res = run_check(zone_dir(tmp_path, lambda z: z.update(withheld_last_end={"energidataservice": "2026-10-24T18:45:00Z"})))
    assert res.returncode == 0, res.stderr


def test_bad_withheld_last_end_fails(tmp_path):
    cases = [{}, [], {"energidataservice": "yesterday"}, {"unknown": "2026-10-24T18:45:00Z"},
             {"energidataservice": None}]
    for n, bad in enumerate(cases):
        d = tmp_path / f"h{n}"
        d.mkdir()
        res = run_check(zone_dir(d, lambda z, bad=bad: z.update(withheld_last_end=bad)))
        assert res.returncode != 0, bad
        assert "withheld_last_end must map" in res.stderr


def test_a_withheld_source_cannot_also_have_a_series(tmp_path):
    res = run_check(zone_dir(tmp_path, lambda z: z.update(withheld_last_end={"esett": "2026-10-24T18:45:00Z"})))
    assert res.returncode != 0
    assert "must not also have a series" in res.stderr


def test_unconfirmed_zeros_need_an_esett_series(tmp_path):
    def breakit(z):
        del z["series"]["esett"]
        z["unconfirmed_zeros"] = [3]
    res = run_check(zone_dir(tmp_path, breakit))
    assert res.returncode != 0
    assert "unconfirmed_zeros must point at eSett" in res.stderr


def test_unconfirmed_zero_on_a_now_entry_passes(tmp_path):
    def change(s):
        s["now"][1]["price"] = 0
        s["now"][1]["unconfirmed_zero"] = True
        s["now"][0]["price"] = 0
    def false_flag(s):
        s["now"][1]["unconfirmed_zero"] = False
    assert run_check(make_dir(tmp_path, summary=change)).returncode == 0
    d = tmp_path / "f"
    d.mkdir()
    res = run_check(make_dir(d, summary=false_flag))
    assert res.returncode == 0, res.stderr


def test_bad_unconfirmed_zero_fails(tmp_path):
    def not_bool(s):
        s["now"][1]["unconfirmed_zero"] = "yes"
    def wrong_source(s):
        s["now"][0]["price"] = 0
        s["now"][0]["unconfirmed_zero"] = True
    def not_zero(s):
        s["now"][1]["unconfirmed_zero"] = True
    for n, (breakit, text) in enumerate([(not_bool, "must be a boolean"), (wrong_source, "only for eSett"), (not_zero, "needs a price of 0")]):
        d = tmp_path / f"u{n}"
        d.mkdir()
        res = run_check(make_dir(d, summary=breakit))
        assert res.returncode != 0
        assert text in res.stderr


def test_forecast_counts_are_checked_when_present(tmp_path):
    def valid(s):
        s["forecast_polls_24h"] = {"ok": 96, "skipped": 0, "error": 0}
    assert run_check(make_dir(tmp_path, summary=valid)).returncode == 0


@pytest.mark.parametrize("value, message", [
    ([1], "forecast_polls_24h must be an object"),
    ({"ok": 1, "skipped": 0, "error": -1}, "forecast_polls_24h.error"),
    ({"ok": 1, "error": 0}, "forecast_polls_24h.skipped"),
])
def test_bad_forecast_counts_fail(tmp_path, value, message):
    def breakit(s):
        s["forecast_polls_24h"] = value
    res = run_check(make_dir(tmp_path, summary=breakit))
    assert res.returncode != 0 and message in res.stderr
