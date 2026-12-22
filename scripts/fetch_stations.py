#!/usr/bin/env python3
"""Fetch Spanish fuel station prices from the Ministry REST service and write a
compact JSON file for the static frontend.

Standard library only. Exits non-zero (and leaves any existing output file
untouched) on any fetch, parse or validation failure.

Usage:
    python scripts/fetch_stations.py [--out data/stations.json] [--input raw.json] [--retries 3]

transform() is mirrored in JavaScript by transformRaw() in js/app.js (the
in-browser "Actualizar precios"): keep field names, limits and checks in step.
"""

import argparse
import datetime as dt
import json
import os
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.request

SOURCES = [
    "https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/",
    "https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/",
]
USER_AGENT = "cheap-fuel-finder/1.0 (static site data job)"
TIMEOUT_S = 180
RETRIES_PER_SOURCE = 3

MIN_STATIONS = 10_000          # refuse to publish if fewer usable stations
MAX_BAD_ROW_RATIO = 0.05       # refuse if more than 5% of rows fail to parse

# Rough bounding box covering mainland Spain, Balearics, Canaries, Ceuta, Melilla.
LAT_RANGE = (27.0, 44.5)
LON_RANGE = (-18.5, 4.6)
PRICE_RANGE = (0.3, 5.0)       # EUR/litre sanity bounds

# Source field names (non-ASCII written as escapes to avoid editor encoding issues).
F_ID = "IDEESS"
F_BRAND = "Rótulo"
F_ADDRESS = "Dirección"
F_LOCALITY = "Localidad"
F_MUNICIPALITY = "Municipio"
F_PROVINCE = "Provincia"
F_HOURS = "Horario"
F_LAT = "Latitud"
F_LON = "Longitud (WGS84)"
F_G95 = "Precio Gasolina 95 E5"
F_LPG = "Precio Gases licuados del petróleo"


class DataError(Exception):
    pass


def log(msg):
    print(msg, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- fetch

def tls_context():
    # sedeaplicaciones.minetur.gob.es only offers RSA key-exchange ciphers
    # (e.g. AES256-GCM-SHA384), which Python's default cipher list excludes.
    # OpenSSL's own DEFAULT list accepts them; certificate and hostname
    # verification stay fully enabled.
    ctx = ssl.create_default_context()
    ctx.set_ciphers("DEFAULT")
    return ctx


def fetch_raw(retries=RETRIES_PER_SOURCE):
    errors = []
    ctx = tls_context()
    for url in SOURCES:
        for attempt in range(1, retries + 1):
            try:
                log(f"GET {url} (attempt {attempt})")
                req = urllib.request.Request(
                    url, headers={"Accept": "application/json", "User-Agent": USER_AGENT}
                )
                with urllib.request.urlopen(req, timeout=TIMEOUT_S, context=ctx) as resp:
                    if resp.status != 200:
                        raise DataError(f"HTTP {resp.status}")
                    ctype = resp.headers.get("Content-Type", "")
                    if "json" not in ctype:
                        raise DataError(f"unexpected Content-Type {ctype!r}")
                    body = resp.read()
                log(f"  got {len(body):,} bytes")
                return json.loads(body.decode("utf-8-sig"))
            except (urllib.error.URLError, TimeoutError, OSError, ValueError, DataError) as e:
                errors.append(f"{url} #{attempt}: {e}")
                log(f"  failed: {e}")
                if attempt < retries:
                    time.sleep(5 * attempt)
    raise DataError("all sources failed:\n  " + "\n  ".join(errors))


# --------------------------------------------------------------------------- parse

def parse_num(s):
    """'1,459' -> 1.459 ; '' -> None. Raises ValueError on garbage."""
    s = (s or "").strip()
    if not s:
        return None
    return float(s.replace(",", "."))


def _last_sunday(year, month):
    d = dt.date(year, month + 1, 1) - dt.timedelta(days=1) if month < 12 else dt.date(year, 12, 31)
    return d - dt.timedelta(days=(d.weekday() + 1) % 7)


def madrid_offset_hours(naive_local):
    """CET/CEST offset for peninsular Spain (EU rule: DST from last Sunday of
    March 02:00 to last Sunday of October 03:00 local). Avoids needing tzdata."""
    y = naive_local.year
    start = dt.datetime.combine(_last_sunday(y, 3), dt.time(2, 0))
    end = dt.datetime.combine(_last_sunday(y, 10), dt.time(3, 0))
    return 2 if start <= naive_local < end else 1


def parse_fecha(s):
    """'01/12/2026 1:19:37' (Madrid local) -> ISO 8601 with offset."""
    try:
        naive = dt.datetime.strptime(s.strip(), "%d/%m/%Y %H:%M:%S")
    except (AttributeError, ValueError) as e:
        raise DataError(f"bad Fecha {s!r}: {e}")
    tz = dt.timezone(dt.timedelta(hours=madrid_offset_hours(naive)))
    return naive.replace(tzinfo=tz).isoformat()


def clean_text(s):
    return " ".join((s or "").split())


def in_range(v, rng):
    return rng[0] <= v <= rng[1]


def transform(data):
    if not isinstance(data, dict):
        raise DataError("response is not a JSON object")
    if data.get("ResultadoConsulta") != "OK":
        raise DataError(f"ResultadoConsulta = {data.get('ResultadoConsulta')!r}")
    updated = parse_fecha(data.get("Fecha"))
    rows = data.get("ListaEESSPrecio")
    if not isinstance(rows, list):
        raise DataError("ListaEESSPrecio missing or not a list")
    if len(rows) < MIN_STATIONS:
        raise DataError(f"only {len(rows)} rows in source (< {MIN_STATIONS})")

    # Guard against renamed fields: these must exist on (nearly) every row.
    required = [F_ID, F_BRAND, F_ADDRESS, F_PROVINCE, F_HOURS, F_LAT, F_LON, F_G95, F_LPG]
    for f in required:
        missing = sum(1 for r in rows if f not in r)
        if missing > len(rows) * MAX_BAD_ROW_RATIO:
            raise DataError(f"field {f!r} missing in {missing} rows (renamed upstream?)")

    out, bad, no_fuel, bad_coords, seen = [], 0, 0, 0, set()
    for r in rows:
        try:
            sid = str(r[F_ID]).strip()
            lat = parse_num(r[F_LAT])
            lon = parse_num(r[F_LON])
            g95 = parse_num(r[F_G95])
            lpg = parse_num(r[F_LPG])
        except (KeyError, ValueError, AttributeError, TypeError):
            bad += 1
            continue
        if not sid or sid in seen:
            bad += 1
            continue
        if lat is None or lon is None or not in_range(lat, LAT_RANGE) or not in_range(lon, LON_RANGE):
            bad_coords += 1
            continue
        if g95 is not None and not in_range(g95, PRICE_RANGE):
            g95 = None
        if lpg is not None and not in_range(lpg, PRICE_RANGE):
            lpg = None
        if g95 is None and lpg is None:
            no_fuel += 1
            continue
        seen.add(sid)
        out.append({
            "id": sid,
            "b": clean_text(r.get(F_BRAND)),
            "a": clean_text(r.get(F_ADDRESS)).rstrip(" ,"),
            "t": clean_text(r.get(F_LOCALITY)) or clean_text(r.get(F_MUNICIPALITY)),
            "p": clean_text(r.get(F_PROVINCE)),
            "h": clean_text(r.get(F_HOURS)),
            "lat": round(lat, 5),
            "lon": round(lon, 5),
            "g95": g95,
            "lpg": lpg,
        })

    log(f"rows={len(rows)} kept={len(out)} bad={bad} bad_coords={bad_coords} no_fuel={no_fuel}")
    if bad > len(rows) * MAX_BAD_ROW_RATIO:
        raise DataError(f"{bad} unparseable rows (> {MAX_BAD_ROW_RATIO:.0%})")
    if len(out) < MIN_STATIONS:
        raise DataError(f"only {len(out)} usable stations (< {MIN_STATIONS})")
    if sum(1 for s in out if s["g95"] is not None) < MIN_STATIONS * 0.8:
        raise DataError("suspiciously few Gasolina 95 prices")
    if sum(1 for s in out if s["lpg"] is not None) < 300:
        raise DataError("suspiciously few LPG prices")

    out.sort(key=lambda s: int(s["id"]) if s["id"].isdigit() else s["id"])
    return {"updated": updated, "count": len(out), "s": out}


# --------------------------------------------------------------------------- write

def write_atomic(path, obj):
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    payload = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    json.loads(payload)  # round-trip sanity check
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".stations-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    log(f"wrote {path} ({len(payload):,} bytes)")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default="data/stations.json", help="output file")
    ap.add_argument("--input", help="parse a previously downloaded raw JSON file instead of fetching")
    ap.add_argument("--retries", type=int, default=RETRIES_PER_SOURCE, choices=range(1, 6),
                    metavar="N", help="attempts per source (1-5, default %(default)s)")
    args = ap.parse_args(argv)
    try:
        if args.input:
            with open(args.input, "rb") as f:
                raw = json.loads(f.read().decode("utf-8-sig"))
        else:
            raw = fetch_raw(args.retries)
        result = transform(raw)
        write_atomic(args.out, result)
    except (DataError, OSError, ValueError) as e:
        log(f"ERROR: {e}")
        log("Existing output (if any) was left unchanged.")
        return 1
    log(f"OK: {result['count']} stations, updated {result['updated']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
