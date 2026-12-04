"""Carry an already signed APK into a manual Android preflight run.

The job reconstructs the exact file from a verified public build input. The
dispatch carries only APK byte differences and public verification data.
"""
import base64
import difflib
import hashlib
import json
from pathlib import Path
import re
import sys
import zlib

UNSIGNED_SHA = "983cf2088f9c4d16cfe79a23f530318151f3f6ffb081e9c8c86205215bf9cb90"
DIGEST = re.compile(r"[0-9a-f]{64}")
WIRE_LIMIT = 55_000
APK_LIMIT = 400_000


def sha(data):
    return hashlib.sha256(data).hexdigest()


def operations(source, target):
    out = []
    cursor = 0
    for old, new, length in difflib.SequenceMatcher(None, source, target, autojunk=True).get_matching_blocks():
        if cursor < new:
            out.append(base64.b64encode(target[cursor:new]).decode("ascii"))
        if length:
            out.append([old, length])
        cursor = new + length
    return out


def restore(source, encoded):
    if not 0 < len(encoded) <= WIRE_LIMIT:
        raise ValueError("Unexpected APK difference length")
    compressed = base64.b64decode(encoded, validate=True)
    decoder = zlib.decompressobj()
    raw = decoder.decompress(compressed, APK_LIMIT)
    if not decoder.eof or decoder.unused_data:
        raise ValueError("Invalid APK difference data")
    chunks = []
    size = 0
    for operation in json.loads(raw):
        if isinstance(operation, str):
            data = base64.b64decode(operation, validate=True)
        else:
            start, length = operation
            if not 0 <= start <= start + length <= len(source):
                raise ValueError("Invalid APK source offset")
            data = source[start:start + length]
        size += len(data)
        if size > APK_LIMIT:
            raise ValueError("Candidate unexpectedly large")
        chunks.append(data)
    return b"".join(chunks)


def pack(unsigned, signed, manifest, payload):
    parsed = json.loads(manifest.read_text(encoding="utf-8-sig"))
    data = signed.read_bytes()
    if sha(data) != parsed["sha256"] or not DIGEST.fullmatch(parsed["certificateSha256"]):
        raise ValueError("Signed APK does not match its manifest")
    encoded = base64.b64encode(zlib.compress(json.dumps(operations(unsigned, data), separators=(",", ":")).encode(), 9)).decode("ascii")
    if restore(unsigned, encoded) != data:
        raise ValueError("APK transport round-trip mismatch")
    with payload.open("x", encoding="utf-8") as file:
        json.dump({
            "release_preflight": True, "apk_delta": encoded, "apk_sha256": parsed["sha256"],
            "certificate_sha256": parsed["certificateSha256"],
        }, file, separators=(",", ":"))
    print("Checked exact transport round-trip", len(encoded), "encoded bytes")


def unpack(unsigned, event, apk):
    inputs = json.loads(event.read_text(encoding="utf-8"))["inputs"]
    expected = inputs["apk_sha256"]
    data = restore(unsigned, inputs["apk_delta"])
    if sha(data) != expected or not DIGEST.fullmatch(inputs["certificate_sha256"]):
        raise ValueError("Candidate byte identity mismatch")
    with apk.open("xb") as file:
        file.write(data)
    (apk.parent / "expected-cert.txt").write_text(inputs["certificate_sha256"] + "\n", encoding="ascii")
    print("Exact candidate", len(data), "bytes", expected)


if __name__ == "__main__":
    command, original, *paths = sys.argv[1:]
    source = Path(original).read_bytes()
    if sha(source) != UNSIGNED_SHA:
        raise ValueError("Unsigned input SHA-256 mismatch")
    {"pack": pack, "unpack": unpack}[command](source, *map(Path, paths))
