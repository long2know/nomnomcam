#!/usr/bin/env python3
"""Build a read-only word -> TSV byte offsets index from the bundled USDA labels."""

import argparse
from collections import defaultdict
import gzip
import hashlib
import io
from pathlib import Path
import re
import struct
import unicodedata


ROOT = Path(__file__).resolve().parents[1] / "src/NomNomCam.Core/Diary"
LABELS = ROOT / "branded-us-2026-10-29.tsv.gz"
INDEX = ROOT / "branded-names-2026-10-29.bin.gz"


def words(text):
    plain = "".join(c for c in unicodedata.normalize("NFD", text.lower()) if not unicodedata.combining(c))
    return re.findall(r"[^\W_]+", plain)


def generate():
    postings = defaultdict(list)
    with gzip.open(LABELS, "rb") as stream:
        offset = 0
        for line in stream:
            name, brand = line.decode().rstrip("\n").split("\t")[-2:]
            for word in set(words(name + " " + brand)):
                postings[word].append(offset)
            offset += len(line)

    raw = io.BytesIO()
    raw.write(struct.pack("<I", len(postings)))
    for word, offsets in sorted(postings.items()):
        key = word.encode()
        raw.write(struct.pack("<H", len(key)) + key + struct.pack("<I", len(offsets)))
        # Sorted offsets allow binary-search intersections. Delta encoding compresses common terms.
        raw.write(struct.pack(f"<{len(offsets)}I", offsets[0], *(b - a for a, b in zip(offsets, offsets[1:]))))
    return raw.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data = generate()
    if args.check:
        if gzip.decompress(INDEX.read_bytes()) != data:
            parser.exit(1, "The bundled word index differs from the USDA TSV.\n")
    else:
        with INDEX.open("wb") as file, gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0) as zipped:
            zipped.write(data)
    print(f"{len(data)} bytes before gzip; sha256 {hashlib.sha256(data).hexdigest()}")
