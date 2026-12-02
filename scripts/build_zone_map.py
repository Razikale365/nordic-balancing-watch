#!/usr/bin/env python3
"""Build the bidding-zone map in site/index.html from entsoe-py's zone outlines.

Usage: build_zone_map.py <entsoe-py checkout>/entsoe/geo/geojson [--check]

Reads the GeoJSON outlines of the 12 Nordic bidding zones that ship with entsoe-py (MIT
licence; built from Natural Earth, NVE for Norway and Svenska kraftnät's elområden map for
Sweden), projects them, simplifies them without opening gaps between neighbouring zones,
checks that a reference town in every zone still lands in it, and writes the map as inline
SVG between the zone-map markers in site/index.html. With --check it writes nothing and
exits 1 when index.html is not what the build would produce.

Building needs shapely (2.1 or newer). The helpers above build() use only the standard
library, so the tests can check the shipped map without it.
"""
import math
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "site" / "index.html"
START, END = "<!-- zone-map:start", "<!-- zone-map:end -->"

# Zone code on the page -> (file name in entsoe-py, name shown on hover).
ZONES = {
    "DK1": ("DK_1", "Denmark west"), "DK2": ("DK_2", "Denmark east"), "FI": ("FI", "Finland"),
    "NO1": ("NO_1", "Norway, Oslo"), "NO2": ("NO_2", "Norway south"), "NO3": ("NO_3", "Norway middle"),
    "NO4": ("NO_4", "Norway north"), "NO5": ("NO_5", "Norway west"),
    "SE1": ("SE_1", "Sweden, Luleå"), "SE2": ("SE_2", "Sweden, Sundsvall"),
    "SE3": ("SE_3", "Sweden, Stockholm"), "SE4": ("SE_4", "Sweden, Malmö"),
}
# The outlines come from different sources and overlap by a few kilometres along the
# national borders. Overlaps go to the country listed first: Norway's outlines are NVE's
# own, Finland's are Natural Earth's, Sweden's were redrawn by hand.
COUNTRY_ORDER = ("NO", "FI", "SE", "DK")

# Lambert azimuthal equal-area on a sphere, centred on the Nordic zones, then scaled to map
# units (y down). One unit is 4 km.
R = 6371008.8
LON0, LAT0 = math.radians(16.0), math.radians(63.0)
METRES_PER_UNIT = 4000.0
SIMPLIFY_M = 2500.0          # simplification tolerance, about 0.6 map units
MIN_PART_KM2 = 150.0         # smaller islands are left out (Gotland and Öland stay)
PAD = 6.0                    # map units around the outlines

# One town inland in every zone: each must land in its own zone, and in no other, on the
# map as shipped. Coordinates are (longitude, latitude).
REFERENCE_TOWNS = {
    "DK1": ("Herning", 8.97, 56.14), "DK2": ("Hillerød", 12.31, 55.93),
    "FI": ("Tampere", 23.76, 61.50),
    "NO1": ("Hamar", 11.07, 60.79), "NO2": ("Kristiansand", 8.00, 58.15),
    "NO3": ("Trondheim", 10.40, 63.43), "NO4": ("Bodø", 14.40, 67.28),
    "NO5": ("Voss", 6.42, 60.63),
    "SE1": ("Boden", 21.69, 65.83), "SE2": ("Östersund", 14.64, 63.18),
    "SE3": ("Örebro", 15.21, 59.27), "SE4": ("Växjö", 14.81, 56.88),
}

# Where each zone's label sits, as an offset in map units from the point deepest inside the
# zone. Small zones get their label at sea with a short leader line.
LABEL_NUDGE = {
    "DK1": (-34.0, -2.0), "DK2": (26.0, 14.0), "NO5": (-26.0, -4.0), "NO2": (-4.0, 6.0),
    "NO1": (2.0, -4.0), "FI": (6.0, 10.0),
}
LEADER_MIN = 10.0            # nudges longer than this get a leader line


def project(lon, lat):
    """Longitude and latitude in degrees -> map units, x east, y south."""
    lam, phi = math.radians(lon) - LON0, math.radians(lat)
    k = math.sqrt(2 / (1 + math.sin(LAT0) * math.sin(phi) + math.cos(LAT0) * math.cos(phi) * math.cos(lam)))
    x = R * k * math.cos(phi) * math.sin(lam)
    y = R * k * (math.cos(LAT0) * math.sin(phi) - math.sin(LAT0) * math.cos(phi) * math.cos(lam))
    return x / METRES_PER_UNIT, -y / METRES_PER_UNIT


def fmt(v):
    """A number with at most one decimal and no padding: 12.0 -> "12", -0.5 -> "-.5"."""
    s = f"{round(v, 1):.1f}".rstrip("0").rstrip(".")
    s = s.replace("0.", ".", 1) if s.startswith("0.") else s.replace("-0.", "-.", 1)
    return "0" if s in ("", "-0", "-") else s


def ring_path(points):
    """One closed ring as path data: the first point absolute, the rest relative. Deltas are
    taken between rounded points, so the outline does not drift."""
    pts = []
    for x, y in points:
        p = (round(x, 1), round(y, 1))
        if not pts or p != pts[-1]:
            pts.append(p)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    if len(pts) < 3:
        return ""
    steps = " ".join(f"{fmt(b[0] - a[0])} {fmt(b[1] - a[1])}" for a, b in zip(pts, pts[1:]))
    return f"M{fmt(pts[0][0])} {fmt(pts[0][1])}l{steps}z"


def rings_from_path(d):
    """Path data written by ring_path -> a list of rings of absolute points."""
    rings = []
    for m in re.finditer(r"M(\S+) (\S+)l([^z]*)z", d):
        x, y = float(m.group(1)), float(m.group(2))
        ring, nums = [(x, y)], [float(n) for n in m.group(3).split()]
        for dx, dy in zip(nums[::2], nums[1::2]):
            x, y = round(x + dx, 1), round(y + dy, 1)
            ring.append((x, y))
        rings.append(ring)
    return rings


def inside(point, rings):
    """Even-odd point-in-polygon over every ring of a zone."""
    x, y = point
    hit = False
    for ring in rings:
        for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
            if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
                hit = not hit
    return hit


def splice(html, svg):
    """index.html with the text between the zone-map markers replaced by svg."""
    a, b = html.index(START), html.index(END)
    a = html.index("-->", a) + 3
    return html[:a] + "\n" + svg + "\n" + html[b:]


# ---------- build (needs shapely) ----------

def load(directory):
    import json
    from shapely.geometry import shape
    from shapely.ops import transform

    def to_metres(x, y, z=None):
        px, py = project(x, y)
        return px * METRES_PER_UNIT, py * METRES_PER_UNIT

    out = {}
    for zone, (name, _) in ZONES.items():
        data = json.loads((Path(directory) / f"{name}.geojson").read_text(encoding="utf-8"))
        geoms = [shape(f["geometry"]) for f in data["features"]]
        out[zone] = transform(to_metres, geoms[0].union_all() if len(geoms) > 1 else geoms[0])
    return out


def clean(geoms):
    """No overlaps between countries (the first in COUNTRY_ORDER keeps the overlap), lakes
    filled, and islands under MIN_PART_KM2 dropped."""
    from shapely import MultiPolygon, Polygon, get_parts, make_valid
    from shapely.ops import unary_union

    taken, out = None, {}
    for country in COUNTRY_ORDER:
        zones = [z for z in ZONES if z.startswith(country)]
        mine = {z: geoms[z] if taken is None else make_valid(geoms[z].difference(taken)) for z in zones}
        out.update(mine)
        taken = unary_union([g for g in ([taken] if taken is not None else []) + list(mine.values())])
    for z, g in out.items():
        parts = [Polygon(p.exterior) for p in get_parts(g) if isinstance(p, Polygon)]
        out[z] = MultiPolygon([p for p in parts if p.area / 1e6 >= MIN_PART_KM2])
    return out


def simplify(geoms):
    """Simplified per country as one coverage, so zones of a country keep one shared border."""
    import shapely

    out = {}
    for country in COUNTRY_ORDER:
        zones = [z for z in ZONES if z.startswith(country)]
        cover = [geoms[z] for z in zones]
        if not shapely.coverage_is_valid(cover):
            raise SystemExit(f"{country}: the zone outlines do not form a clean coverage")
        for z, g in zip(zones, shapely.coverage_simplify(cover, SIMPLIFY_M)):
            out[z] = shapely.transform(g, lambda c: c / METRES_PER_UNIT)
    return out


def check_towns(paths):
    """Every reference town in its own zone and no other, on the paths as written."""
    rings = {z: rings_from_path(d) for z, d in paths.items()}
    errors = []
    for zone, (town, lon, lat) in REFERENCE_TOWNS.items():
        hits = [z for z, r in rings.items() if inside(project(lon, lat), r)]
        if hits != [zone]:
            errors.append(f"{town} should be in {zone}, is in {hits or 'no zone'}")
    return errors


def labels(geoms):
    from shapely import get_parts
    from shapely.ops import polylabel

    out = {}
    for z, g in geoms.items():
        main = max(get_parts(g), key=lambda p: p.area)
        p = polylabel(main, tolerance=0.5)
        dx, dy = LABEL_NUDGE.get(z, (0.0, 0.0))
        out[z] = ((p.x, p.y), (p.x + dx, p.y + dy))
    return out


def source_version(directory):
    try:
        return subprocess.run(["git", "-C", str(directory), "log", "-1", "--format=%h", "--", "."],
                              capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return ""


def render(geoms, paths, places, version):
    xs, ys = [], []
    for g in geoms.values():
        x0, y0, x1, y1 = g.bounds
        xs += [x0, x1]
        ys += [y0, y1]
    x0, y0 = math.floor(min(xs) - PAD), math.floor(min(ys) - PAD)
    w, h = math.ceil(max(xs) + PAD) - x0, math.ceil(max(ys) + PAD) - y0
    src = f" from entsoe-py {version}" if version else ""
    lines = [
        f"<!-- Generated by scripts/build_zone_map.py{src}; edit the script, not this block. -->",
        f'<svg id="ex-map" class="ex-map" viewBox="{x0} {y0} {w} {h}" role="group" '
        'aria-label="Map of the 12 Nordic bidding zones. Use the Bidding zone list to choose a zone with the keyboard.">',
        '<g class="ex-zones">',
    ]
    for z, d in paths.items():
        lines.append(f'<path class="ex-zone" data-zone="{z}" d="{d}"><title>{z} · {ZONES[z][1]}</title></path>')
    lines.append('</g><g class="ex-labels">')
    for z, ((ax, ay), (lx, ly)) in places.items():
        leader = math.hypot(lx - ax, ly - ay) > LEADER_MIN
        line = (f'<line class="ex-leader" x1="{fmt(ax - lx)}" y1="{fmt(ay - ly)}" x2="0" y2="0"/>' if leader else "")
        lines.append(f'<g class="ex-label" data-zone="{z}" transform="translate({fmt(lx)} {fmt(ly)})">{line}'
                     f'<text class="ex-code" y="-1">{z}</text><text class="ex-val" y="11"></text></g>')
    lines.append("</g></svg>")
    return "\n".join(lines)


def build(directory):
    from shapely import get_parts

    geoms = simplify(clean(load(directory)))
    paths = {}
    for z, g in geoms.items():
        rings = sorted(get_parts(g), key=lambda p: -p.area)
        paths[z] = "".join(ring_path(list(p.exterior.coords)) for p in rings)
    errors = check_towns(paths)
    if errors:
        raise SystemExit("the simplified map puts towns in the wrong zone:\n" + "\n".join(errors))
    return render(geoms, paths, labels(geoms), source_version(directory))


def main(argv):
    args = [a for a in argv[1:] if a != "--check"]
    if len(args) != 1:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    html = INDEX.read_text(encoding="utf-8")
    new = splice(html, build(args[0]))
    if "--check" in argv:
        if new != html:
            print("site/index.html: the zone map is not what the build produces", file=sys.stderr)
            return 1
        print("OK: the zone map in site/index.html is up to date")
        return 0
    INDEX.write_text(new, encoding="utf-8", newline="\n")
    print(f"wrote the zone map into {INDEX.relative_to(ROOT)} ({len(new) - len(html):+d} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
