import gzip
import io
from pathlib import Path
import runpy
import unittest
from decimal import Decimal


generator = runpy.run_path(Path(__file__).with_name("generate-branded-catalog.py"))
generate = generator["generate"]
records = generator["records"]


def product(code="044000032029", fdc_id=123, published="2/24/2026", unit="GRM"):
    entries = [
        (1008, "kcal", 470, "calories", Decimal("159.8")),
        (1005, "g", Decimal("73.5"), "carbohydrates", 25),
        (1003, "g", Decimal("2.94"), "protein", 1),
        (1004, "g", 0, "fat", 0),
    ]
    return {
        "dataType": "Branded", "marketCountry": "United States", "gtinUpc": code, "fdcId": fdc_id,
        "publicationDate": published, "modifiedDate": "2/19/2026", "servingSizeUnit": unit, "servingSize": 34,
        "description": "CHOCOLATE COOKIES", "brandName": "Test Brand", "brandOwner": "Test Company",
        "packageWeight": "340 g",
        "foodNutrients": [
            {"nutrient": {"id": nid, "unitName": measure}, "amount": amount,
             "foodNutrientDerivation": {"code": "LCCS"}} for nid, measure, amount, _, _ in entries
        ],
        "labelNutrients": {key: {"value": value} for _, _, _, key, value in entries},
    }


class BrandedGeneratorTests(unittest.TestCase):
    def test_latest_normalized_code_wins_and_an_unsupported_new_label_hides_old_label(self):
        old = product(published="2/3/2025")
        new = product("0044000032029", fdc_id=124)
        ml = product("00044000032029", fdc_id=125, published="10/22/2026", unit="mL")
        package, counts = generate([new, old])
        self.assertEqual(package, generate([old, new])[0])
        self.assertEqual(1, counts["latest_us_codes"])
        self.assertEqual(
            "00044000032029\t124\t2026-02-24\t34000\t470000\t73500\t2940\t0\tCHOCOLATE COOKIES\tTest Brand\n",
            gzip.decompress(package).decode(),
        )
        self.assertEqual(b"", gzip.decompress(generate([new, ml, old])[0]))
        self.assertEqual(1, generate([ml, old, new])[1]["not_gram_basis"])

    def test_numeric_zero_is_not_the_same_as_missing_or_percent_daily_value(self):
        food = product()
        self.assertEqual("included", generator["label"](food)[0])
        food["foodNutrients"][-1]["foodNutrientDerivation"]["code"] = "LCCD"
        self.assertEqual("not_label_amount", generator["label"](food)[0])
        food["foodNutrients"][-1]["foodNutrientDerivation"]["code"] = "LCCS"
        food["labelNutrients"]["fat"]["value"] = None
        self.assertEqual("incomplete_nutrients", generator["label"](food)[0])

    def test_pinned_zip_member_framing_keeps_final_record_and_rejects_truncation(self):
        member = b'{"BrandedFoods": [\n{"fdcId": 2},\n{"fdcId": 3}]}\n'
        self.assertEqual([2, 3], [food["fdcId"] for food in records(io.BytesIO(member))])
        with self.assertRaises(ValueError):
            list(records(io.BytesIO(member[:-4])))
