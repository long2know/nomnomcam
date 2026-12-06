import copy
import http.client
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import fixtures
from score import score


HERE = Path(__file__).resolve().parent


def pair(meal, before_kcal=None, after_kcal=None):
    correct = meal["correction"]
    target = next(part for part in meal["components"] if part["id"] == correct["reference_id"])
    side = next(part for part in meal["components"] if part != target)
    needed = meal["totals"]["kcal"]
    primary = {"id": "target", "reference_id": target["id"], "name": target["name"],
               "grams": 50, "kcal": (needed if before_kcal is None else before_kcal) - 10,
               "fat_g": 8, "carbs_g": 10, "protein_g": 20}
    secondary = {"id": "side", "reference_id": side["id"], "name": side["name"], "grams": 15, "kcal": 10,
                 "fat_g": 1, "carbs_g": 1, "protein_g": 1}
    corrected = dict(primary, grams=correct["grams"], kcal=(needed if after_kcal is None else after_kcal) - 10)
    return {
        "dish_id": meal["dish_id"], "photo_sha256": meal["image"]["sha256"], "status": "ok",
        "correction": {"item_id": "target", "grams": correct["grams"]},
        "before": {"elapsed_ms": 1000, "items": [primary, secondary]},
        "after": {"elapsed_ms": 123, "items": [corrected, secondary.copy()]},
    }


def mock_local_run(records):
    return {
        "schema_version": 1, "mode": "local_ollama", "observations": records,
        "run": {"app_revision": "unit-test", "ollama_version": "test-version", "model": "not-a-model",
                "model_digest": "sha256:" + "a" * 64, "hardware": "no-device", "settings": "not-measured"},
    }


class QualificationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = fixtures.load_manifest()
        cls.meals = cls.manifest["meals"]

    def test_example_cli_matches_committed_report_and_never_qualifies(self):
        proc = subprocess.run(
            [sys.executable, "-B", str(HERE / "score.py"), str(HERE / "synthetic-observations.json")],
            check=False, capture_output=True, text=True,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        report = json.loads(proc.stdout)
        self.assertEqual(report, json.loads((HERE / "synthetic-report.json").read_text(encoding="utf-8")))
        before, after = (report["meals"][0][step] for step in ("before", "after"))
        self.assertAlmostEqual(before["kcal_ape_pct"], 28.00329, places=5)
        self.assertAlmostEqual(after["kcal_ape_pct"], 1.481078, places=5)
        self.assertAlmostEqual(after["macro_ae_g"]["protein_g"], 10.288002)
        self.assertEqual(before["missing_components"], {"count": 1, "reference_ids": ["ingr_0000000037"]})
        self.assertEqual(after["spurious_components"], {"count": 1, "item_ids": ["row-b"]})

        full = mock_local_run([pair(meal) for meal in self.meals])
        full["mode"] = "synthetic"
        self.assertEqual(score(self.manifest, full)["qualification"], {
            "status": "not_qualified", "reasons": ["not_measured_local_ollama"],
        })

    def test_measures_paired_stages_and_nearest_rank_p90(self):
        records = []
        for index, meal in enumerate(self.meals):
            kcal = meal["totals"]["kcal"]
            rec = pair(meal, kcal * (1 + (index + 10) / 100), kcal * (1 - index / 100))
            rec["after"]["elapsed_ms"] = 20 * (20 - index)
            records.append(rec)
        result = score(self.manifest, mock_local_run(records))
        before, after = (result["summary"][step] for step in ("before", "after"))
        self.assertAlmostEqual(before["kcal_ape_pct"]["median"], 19.5)
        self.assertAlmostEqual(before["kcal_ape_pct"]["p90"], 27)
        self.assertAlmostEqual(after["kcal_ape_pct"]["median"], 9.5)
        self.assertAlmostEqual(after["kcal_ape_pct"]["p90"], 17)
        self.assertEqual(after["elapsed_ms"], {"median": 210, "p90": 360})
        self.assertAlmostEqual(
            after["macro_mae_g"]["fat_g"], sum(abs(meal["totals"]["fat_g"] - 9) for meal in self.meals) / 20
        )

    def test_threshold_is_inclusive_and_requires_complete_provenance(self):
        manifest = copy.deepcopy(self.manifest)
        for meal in manifest["meals"]:
            meal["totals"]["kcal"] = 200
        boundary = mock_local_run([pair(meal, after_kcal=250) for meal in manifest["meals"]])
        report = score(manifest, boundary)
        self.assertEqual(report["summary"]["after"]["kcal_ape_pct"]["median"], 25)
        self.assertEqual(report["qualification"]["status"], "provisional_pass")
        for record in boundary["observations"]:
            record["after"]["items"][0]["kcal"] += 0.1
        self.assertEqual(score(manifest, boundary)["qualification"]["reasons"], [
            "post_correction_median_over_25_pct",
        ])
        boundary["run"]["model_digest"] = "untagged"
        self.assertIn("run: model_digest must be", score(manifest, boundary)["input_issues"][0])

    def test_unrelated_additions_removals_and_edits_count_once_despite_reordering(self):
        records = [pair(meal) for meal in self.meals]
        before, after = (records[0][step]["items"] for step in ("before", "after"))
        extra = dict(before[1], reference_id=None, kcal=0)
        before.extend([dict(extra, id="removed"), dict(extra, id="kept")])
        after[1].update(name="changed name", grams=16, fat_g=4)
        after.extend([dict(extra, id="kept"), dict(extra, id="added")])
        after.reverse()
        result = score(self.manifest, mock_local_run(records))
        self.assertEqual(result["meals"][0]["unrelated_changes"], {"count": 3, "item_ids": ["added", "removed", "side"]})
        self.assertEqual(result["summary"]["unrelated_changed_items"], 3)
        self.assertEqual(result["qualification"]["reasons"], ["unrelated_items_changed"])

    def test_failures_are_explicit_and_partial_stages_do_not_affect_pair_metrics(self):
        rows = [pair(meal) for meal in self.meals[:7]]
        rows[0] = {"dish_id": rows[0]["dish_id"], "status": "offline", "reason": "timeout"}
        rows[1]["after"]["items"][0]["grams"] += 1
        del rows[2]["after"]
        rows[3]["after"]["elapsed_ms"] = True
        rows[5]["photo_sha256"] = rows[6]["photo_sha256"]
        result = score(self.manifest, mock_local_run([*rows, rows[4], {}, {"dish_id": "different-dish"}]))
        self.assertEqual(result["counts"], {
            "expected": 20, "ok": 1, "offline": 1, "unresolved": 1, "malformed": 3, "incomplete": 14, "input_issues": 2,
            "quota": 0, "unsupported": 0,
        })
        self.assertEqual([item["status"] for item in result["meals"][:7]],
                         ["offline", "unresolved", "incomplete", "malformed", "malformed", "malformed", "ok"])
        self.assertIn("prespecified grams", result["meals"][1]["reason"])
        self.assertIn("after: missing after", result["meals"][2]["reason"])
        self.assertIn("finite number", result["meals"][3]["reason"])
        self.assertIn("2 observations", result["meals"][4]["reason"])
        self.assertIn("held-out PNG", result["meals"][5]["reason"])
        self.assertIn("before", result["meals"][2])
        self.assertEqual(result["summary"]["before"]["kcal_ape_pct"]["median"], result["meals"][6]["before"]["kcal_ape_pct"])
        self.assertEqual(result["qualification"]["reasons"], ["input_issues", "incomplete_or_invalid_pairs"])

    def test_unknown_nutrition_blocks_pair_but_still_compares_excluded_rows(self):
        unknown, complete = (pair(meal) for meal in self.meals[:2])
        for record in (unknown, complete):
            ignored = dict(record["before"]["items"][1], id="ignored", reference_id=None, included=False,
                           kcal=None, fat_g=None, carbs_g=None, protein_g=None, state=1)
            for step in ("before", "after"):
                record[step]["items"].append(ignored.copy())
        unknown["before"]["items"][0].update(kcal=None, fat_g=None, grams=None)
        unknown["after"]["items"][0].update(kcal=None, fat_g=None)
        unknown["after"]["items"][-1]["state"] = 2
        result = score(self.manifest, mock_local_run([unknown, complete]))
        partial = result["meals"][0]
        self.assertEqual(partial["status"], "incomplete")
        self.assertIsNone(partial["after"]["kcal_ape_pct"])
        self.assertIsNone(partial["after"]["macro_ae_g"]["fat_g"])
        self.assertEqual(partial["after"]["spurious_components"]["count"], 0)
        self.assertEqual(partial["unrelated_changes"], {"count": 1, "item_ids": ["ignored"]})
        self.assertEqual(result["meals"][1]["status"], "ok")
        coverage = result["summary"]["available_previews"]["before"]
        self.assertEqual((coverage["previews"], coverage["kcal_count"], coverage["unknown_nutrition_rows"]), (2, 1, 1))
        self.assertEqual(coverage["macro_counts"], {"fat_g": 1, "carbs_g": 2, "protein_g": 2})

    def test_image_verification_rejects_same_length_wrong_bytes(self):
        meal = self.meals[0]
        pin = meal["image"]
        body = BytesIO(fixtures.PNG_SIGNATURE + bytes(pin["bytes"] - len(fixtures.PNG_SIGNATURE)))
        body.status = http.client.OK
        body.headers = {"x-goog-generation": pin["generation"], "Content-Length": str(pin["bytes"])}
        with patch("fixtures.http.client.HTTPSConnection") as factory:
            connection = factory.return_value
            connection.getresponse.return_value = body
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                fixtures.verify_images({"meals": [meal]})
        connection.request.assert_called_once_with(
            "GET",
            f"{fixtures.ROOT}/imagery/realsense_overhead/{meal['dish_id']}/rgb.png?generation={pin['generation']}",
            headers={"Accept-Encoding": "identity"},
        )


if __name__ == "__main__":
    unittest.main()
