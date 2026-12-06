#!/usr/bin/env python3
"""Compare bundled NSM polygons with both upstreams, without changing files by default.

    python3 scripts/check-nsm-source.py
    python3 scripts/check-nsm-source.py --stamp-local

The second command updates only local verification metadata after a complete,
matching check. It never publishes anything and never changes ``retrieved``.
Exit codes: 0 = match, 1 = error/incomplete verification, 2 = source differences.
Requires only the Python standard library.
"""

import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import urllib.parse
import urllib.request


SOURCE_URL = "https://dronesoner.no/data/forbud_nsm_sensor.geojson"
PRIMARY_URL = (
    "https://services9.arcgis.com/qCxEdsGu1A7NwfY1/ArcGIS/rest/services/"
    "Forbudsomr%C3%A5derNSM_v/FeatureServer/0"
)
COUNT_URL = PRIMARY_URL + "/query?" + urllib.parse.urlencode(
    {"where": "1=1", "returnCountOnly": "true", "f": "json"}
)
QUERY_URL = PRIMARY_URL + "/query?" + urllib.parse.urlencode(
    {"where": "1=1", "outFields": "*", "returnGeometry": "true", "outSR": 4326, "f": "geojson"}
)
MAX_RESPONSE_BYTES = 20 * 1024 * 1024


def _no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON key: " + key)
        result[key] = value
    return result


def _invalid_constant(value):
    raise ValueError("Non-finite JSON number: " + value)


def parse_json(raw):
    return json.loads(raw, object_pairs_hook=_no_duplicates, parse_constant=_invalid_constant)


def fetch_document(url, timeout):
    request = urllib.request.Request(url, headers={
        "Accept": "application/geo+json, application/json",
        "Cache-Control": "no-cache",
        "User-Agent": "Kjorelogg-NSM-source-check/1.0",
    })
    deadline = time.monotonic() + timeout
    with urllib.request.urlopen(request, timeout=timeout) as response:
        if response.status != 200:
            raise ValueError("Expected HTTP 200 from " + url)
        chunks, size = [], 0
        while True:
            if time.monotonic() >= deadline:
                raise TimeoutError("Source download exceeded its time limit: " + url)
            chunk = response.read1(65536)
            if time.monotonic() >= deadline:
                raise TimeoutError("Source download exceeded its time limit: " + url)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_RESPONSE_BYTES:
                raise ValueError("Source response exceeds 20 MiB: " + url)
            chunks.append(chunk)
        raw = b"".join(chunks)
        expected_length = response.headers.get("Content-Length")
        if expected_length is not None and int(expected_length) != len(raw):
            raise ValueError("Incomplete HTTP response body: " + url)
        data = parse_json(raw)
        if not isinstance(data, dict) or data.get("error"):
            raise ValueError("Invalid or failed source response: " + url)
        return data, {
            "url": url,
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
            "etag": response.headers.get("ETag"),
            "lastModified": response.headers.get("Last-Modified"),
        }


def _freeze(value):
    return tuple(_freeze(item) for item in value) if isinstance(value, list) else value


def _validate_polygon(coordinates):
    if not isinstance(coordinates, list) or not coordinates:
        raise ValueError("Polygon without rings")
    for ring in coordinates:
        if not isinstance(ring, list) or len(ring) < 4 or ring[0] != ring[-1]:
            raise ValueError("Polygon ring must contain at least four positions and be closed")
        for position in ring:
            if (not isinstance(position, list) or len(position) < 2
                    or any(type(n) not in (int, float) or not math.isfinite(n) for n in position)
                    or not -180 <= position[0] <= 180 or not -90 <= position[1] <= 90):
                raise ValueError("Invalid WGS84 polygon position")
        if len({tuple(position[:2]) for position in ring}) < 3:
            raise ValueError("Polygon ring has fewer than three distinct positions")


class NoDrawablePolygons(ValueError):
    def __init__(self, summary):
        super().__init__("Source contains no drawable polygons")
        self.summary = summary


def summarize_collection(data):
    if not isinstance(data, dict) or data.get("type") != "FeatureCollection" or not isinstance(data.get("features"), list):
        raise ValueError("Expected a GeoJSON FeatureCollection")
    if data.get("exceededTransferLimit"):
        raise ValueError("Source reports exceededTransferLimit; complete data were not returned")
    crs = data.get("crs")
    if crs is not None and crs not in (
        {"type": "name", "properties": {"name": "EPSG:4326"}},
        {"type": "name", "properties": {"name": "urn:ogc:def:crs:OGC:1.3:CRS84"}},
    ):
        raise ValueError("Unknown source coordinate reference system")
    polygons, missing = Counter(), 0
    for feature in data["features"]:
        if (not isinstance(feature, dict) or feature.get("type") != "Feature"
                or "geometry" not in feature or not isinstance(feature.get("properties"), dict)):
            raise ValueError("Malformed GeoJSON feature")
        geometry = feature["geometry"]
        if geometry is None:
            missing += 1
            continue
        name = feature["properties"].get("navn")
        if name is not None and not isinstance(name, str):
            raise ValueError("Invalid zone name")
        if not isinstance(geometry, dict) or geometry.get("type") not in ("Polygon", "MultiPolygon"):
            raise ValueError("Unexpected non-polygon geometry")
        coordinates = geometry.get("coordinates")
        if geometry["type"] == "Polygon":
            _validate_polygon(coordinates)
        else:
            if not isinstance(coordinates, list) or not coordinates:
                raise ValueError("MultiPolygon without polygons")
            for polygon in coordinates:
                _validate_polygon(polygon)
        polygons[(name, geometry["type"], _freeze(coordinates))] += 1
    summary = {"recordCount": len(data["features"]), "polygonCount": sum(polygons.values()), "missingGeometryCount": missing}
    if not polygons:
        raise NoDrawablePolygons(summary)
    return polygons, summary


def _edit_timestamp(metadata):
    info = metadata.get("editingInfo")
    value = info.get("dataLastEditDate") if isinstance(info, dict) else None
    if type(value) is not int or value <= 0:
        raise ValueError("NSM source has no known editingInfo.dataLastEditDate")
    return datetime.fromtimestamp(value / 1000, timezone.utc)


def _iso(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def metadata_text(original, updates):
    """Replace top-level metadata values while preserving all other source bytes."""
    decoder = json.JSONDecoder()
    index, spans = original.index("{") + 1, {}
    while True:
        while original[index].isspace():
            index += 1
        if original[index] == "}":
            closing = index
            break
        key, index = decoder.raw_decode(original, index)
        while original[index].isspace():
            index += 1
        if original[index] != ":":
            raise ValueError("Invalid metadata separator")
        index += 1
        while original[index].isspace():
            index += 1
        start = index
        _, index = decoder.raw_decode(original, index)
        spans[key] = (start, index)
        while original[index].isspace():
            index += 1
        if original[index] == ",":
            index += 1
        elif original[index] != "}":
            raise ValueError("Invalid metadata object")
    encode = lambda value: json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    replacements = [(spans[key][0], spans[key][1], encode(value)) for key, value in updates.items() if key in spans]
    missing = [encode(key) + ":" + encode(value) for key, value in updates.items() if key not in spans]
    if missing:
        replacements.append((closing, closing, "," + ",".join(missing)))
    for start, end, text in sorted(replacements, reverse=True):
        original = original[:start] + text + original[end:]
    return original


def stamp_metadata(path, original, updates):
    if path.is_symlink():
        raise ValueError("Refusing to replace a symlink; use the actual bundle path")
    replacement = metadata_text(original.decode("utf-8"), updates).encode("utf-8")
    before, after = parse_json(original), parse_json(replacement)
    if {k: v for k, v in before.items() if k not in updates} != {k: v for k, v in after.items() if k not in updates}:
        raise ValueError("Metadata update would change unrelated data")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".nsm-check-", dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            os.chmod(temporary, stat.S_IMODE(path.stat().st_mode))
            output.write(replacement)
            output.flush()
            os.fsync(output.fileno())
        if path.read_bytes() != original:
            raise ValueError("Bundle changed during verification; refusing to overwrite it")
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def check_sources(bundle, stamp=False, timeout=20, now=None, verified=None):
    # Optional in-memory handoff, populated only after complete validation.
    if verified is not None:
        verified.clear()
    report = {"status": "error", "bundle": str(bundle), "stamped": False, "sources": {}, "warnings": []}
    report["attemptedAt"] = _iso(now or datetime.now(timezone.utc))
    stage = "bundle_read"
    try:
        original = bundle.read_bytes()
        stage = "bundle_validation"
        bundled = parse_json(original)
        local_polygons, report["bundled"] = summarize_collection(bundled)
        report["baseline"] = {key: bundled.get(key) for key in (
            "retrieved", "sourceCheckedAt", "sourceDataLastEditedAt",
            "sourceRecordCount", "sourceMissingGeometryCount", "sourceSha256",
        )}
        report["bundleSha256"] = hashlib.sha256(original).hexdigest()
        if bundled.get("source") != SOURCE_URL:
            raise ValueError("Bundle source does not match the documented dronesoner URL")
        stage = "fetch_dronesoner"
        source, report["sources"]["dronesoner"] = fetch_document(SOURCE_URL, timeout)
        stage = "fetch_primary_metadata"
        metadata, report["sources"]["primaryMetadata"] = fetch_document(PRIMARY_URL + "?f=json", timeout)
        stage = "fetch_primary_count"
        count_data, report["sources"]["primaryCount"] = fetch_document(COUNT_URL, timeout)
        stage = "primary_count_validation"
        count, maximum = count_data.get("count"), metadata.get("maxRecordCount")
        if type(count) is not int or count <= 0 or type(maximum) is not int or maximum <= 0:
            raise ValueError("NSM count or maxRecordCount is missing/invalid")
        if count > maximum:
            raise ValueError("NSM record count exceeds maxRecordCount; pagination is required before verification")
        stage = "fetch_primary_query"
        primary, report["sources"]["primaryQuery"] = fetch_document(QUERY_URL, timeout)
        stage = "fetch_primary_metadata_after"
        metadata_after, report["sources"]["primaryMetadataAfter"] = fetch_document(PRIMARY_URL + "?f=json", timeout)
        stage = "primary_metadata_validation"
        edited = _edit_timestamp(metadata)
        if edited != _edit_timestamp(metadata_after):
            stage = "source_changed_during_check"
            raise ValueError("NSM source changed during verification; run the check again")
        checked = now or datetime.now(timezone.utc)
        if edited > checked:
            raise ValueError("NSM data edit date is in the future; check the system clock")
        report["observedPrimaryEditedAt"] = _iso(edited)
        stage = "dronesoner_validation"
        remote_polygons, report["dronesoner"] = summarize_collection(source)
        stage = "primary_geometry_validation"
        primary_polygons, report["primary"] = summarize_collection(primary)
        stage = "primary_count_comparison"
        if report["primary"]["recordCount"] != count:
            raise ValueError("NSM query is incomplete: feature count differs from count query")
        matches = {
            "bundleMatchesDronesoner": local_polygons == remote_polygons,
            "bundleMatchesPrimary": local_polygons == primary_polygons,
            "sourceRecordCountsMatch": report["dronesoner"] == report["primary"],
        }
        report["comparison"] = matches
        report["checkedAt"] = _iso(checked)
        missing = report["dronesoner"]["missingGeometryCount"]
        if missing:
            report["warnings"].append(f"Kilden inneholder {missing} oppføringer uten geometri som ikke kan vises; dette er ikke dokumentasjon for {missing} ulike områder.")
        patch = {
            "sourceCheckedAt": _iso(checked),
            "sourceDataLastEditedAt": _iso(edited),
            "sourceRecordCount": count,
            "sourceMissingGeometryCount": missing,
            "sourcePrimaryUrl": PRIMARY_URL,
            "sourceSha256": report["sources"]["dronesoner"]["sha256"],
        }
        if verified is not None:
            verified.update(original=original, bundled=bundled, source=source,
                            local=local_polygons, remote=remote_polygons, primary=primary_polygons,
                            metadata=patch)
        if not all(matches.values()):
            report["status"] = "changed"
            return report, 2
        report["metadataPatch"] = patch
        if stamp:
            stage = "stamp"
            stamp_metadata(bundle, original, patch)
            report["stamped"] = True
        report["status"] = "match"
        return report, 0
    except (OSError, ValueError, KeyError, TypeError, OverflowError, http.client.HTTPException) as error:
        report["failureStage"] = stage
        if isinstance(error, NoDrawablePolygons):
            key = {"bundle_validation": "bundled", "dronesoner_validation": "dronesoner",
                   "primary_geometry_validation": "primary"}.get(stage)
            if key is not None:
                report[key] = error.summary
        report["error"] = str(error)
        return report, 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", type=Path, default=Path(__file__).resolve().parents[1] / "docs/nsm-zones.geojson")
    parser.add_argument("--stamp-local", action="store_true", help="Update only local verification metadata after an exact successful check")
    parser.add_argument("--timeout", type=float, default=20, help="HTTP socket timeout in seconds (default: 20)")
    args = parser.parse_args()
    if not math.isfinite(args.timeout) or not 0 < args.timeout <= 60:
        parser.error("--timeout must be greater than zero and at most 60 seconds")
    report, code = check_sources(args.bundle, args.stamp_local, args.timeout)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return code


if __name__ == "__main__":
    sys.exit(main())
