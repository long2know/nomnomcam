import json
import unittest

from w4_eval import Failure, Sanitizer, checked, reconcile


class W4EvaluationTests(unittest.TestCase):
    def test_only_unique_included_identity_can_be_corrected(self):
        refs = [{"id": "p", "name": "roasted potatoes"}, {"id": "s", "name": "steak"}]
        plate = {"id": "alpha", "included": True, "name": "Potatoes, cooked", "food": None}
        background = dict(plate, id="background", included=False)
        self.assertEqual(reconcile([plate, background], refs, "p"), ({"alpha": "p"}, "alpha", 1, 0))
        duplicate = dict(plate, id="beta", name="Roasted potatoes")
        self.assertEqual(reconcile([plate, duplicate], refs, "p"), ({"alpha": "p"}, None, 2, 0))
        self.assertEqual(reconcile([dict(plate, name="Mashed potatoes")], refs, "p"), ({}, None, 0, 0))

    def test_sanitized_snapshots_preserve_unknowns_and_row_changes_without_raw_labels(self):
        source = {
            "id": "raw-identifier",
            "name": "raw candidate name",
            "included": True,
            "weightMg": 12600,
            "nutrition": {"kcalMilli": None, "carbsMg": 1200, "proteinMg": 0, "fatMg": None},
            "origins": {"portion": {"source": "estimated"}},
        }
        sanitizer = Sanitizer()
        before = sanitizer.preview({"items": [source], "totals": source["nutrition"]}, 127, {}, 0)["items"][0]
        changed = dict(source, origins={"portion": {"source": "manual"}})
        after = sanitizer.preview({"items": [changed], "totals": source["nutrition"]}, 142, {}, 0)["items"][0]
        self.assertEqual((before["id"], after["id"]), ("row-1", "row-1"))
        self.assertEqual((before["name"], after["name"]), ("label-1", "label-1"))
        self.assertNotEqual(before["state"], after["state"])
        self.assertEqual((after["grams"], after["carbs_g"], after["kcal"]), (12.6, 1.2, None))
        self.assertNotIn("raw", json.dumps(after))
        with self.assertRaisesRegex(Failure, "preview_included_totals_inconsistent"):
            sanitizer.preview({"items": [changed], "totals": dict(source["nutrition"], kcalMilli=0)}, 142, {}, 0)

    def test_http_failure_evidence_distinguishes_quota_unsupported_and_invalid_output(self):
        for status, code, category in ((429, "ai_quota", "quota"), (415, "unsupported_image", "unsupported"),
                                       (502, "ai_invalid_output", "malformed")):
            with self.subTest(status=status), self.assertRaises(Failure) as raised:
                checked((status, {}, json.dumps({"code": code, "detail": "private text"}).encode()), 200)
            self.assertEqual((raised.exception.status, str(raised.exception)), (category, code))


if __name__ == "__main__":
    unittest.main()
