import csv
import importlib.util
import io
import unittest
from pathlib import Path

import osmium

spec = importlib.util.spec_from_file_location("public_venues", Path(__file__).with_name("generate-public-venues.py"))
generator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(generator)


class VenueExtractTests(unittest.TestCase):
    def test_only_tagged_public_nodes_and_complete_closed_ways_have_pins(self):
        poi = '<tag k="amenity" v="cafe"/><tag k="name" v="Example café"/><tag k="addr:city" v="Teston"/>'
        xml = f"""<osm version="0.6">
            <node id="1" lat="0.1" lon="0.1">{poi}<tag k="contact:phone" v="unused-marker"/></node>
            <node id="2" lat="0.2" lon="0.1">{poi}<tag k="access" v="private"/></node>
            <node id="3" lat="0.3" lon="0.1">{poi}<tag k="disused" v="yes"/></node>
            <node id="4" lat="0.4" lon="0.1"><tag k="amenity" v="cafe"/><tag k="name" v="Unknown locality"/></node>
            <node id="5" lat="3.0" lon="0.1">{poi}</node>
            <node id="6" lat="0.1" lon="0.1"/><node id="7" lat="0.1" lon="0.2"/><node id="8" lat="0.3" lon="0.2"/>
            <way id="9"><nd ref="6"/><nd ref="7"/><nd ref="8"/><nd ref="6"/>{poi}
               <tag k="addr:housenumber" v="1"/><tag k="addr:street" v="Example St"/></way>
            <way id="10"><nd ref="6"/><nd ref="7"/><nd ref="9999"/><nd ref="6"/>{poi}</way>
        </osm>"""
        output = generator.extract(osmium.io.FileBuffer(xml.encode(), "osm"), dict(south=0, west=0, north=1, east=1)).decode()
        rows = list(csv.DictReader(io.StringIO(output), delimiter="\t"))
        self.assertEqual(["osm:node:1", "osm:way:9"], [r["placeId"] for r in rows])
        self.assertEqual(("10000", "10000", ""), (rows[0]["latitudeE5"], rows[0]["longitudeE5"], rows[0]["publicAddress"]))
        self.assertEqual(("20000", "15000", "1 Example St"), (rows[1]["latitudeE5"], rows[1]["longitudeE5"], rows[1]["publicAddress"]))
        self.assertNotIn("unused-marker", output)


if __name__ == "__main__":
    unittest.main()
