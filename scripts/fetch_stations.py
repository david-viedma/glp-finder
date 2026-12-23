#!/usr/bin/env python3
"""Fetch Spanish fuel station prices from the Ministry and write a compact JSON
file for the static frontend.

Sources, tried in order:
  1. the Geoportal's hourly spreadsheet of all stations (.xls). Since Dec 2026
     it's the only Ministry source GitHub's runners can reach. Reading it needs
     xlrd (scripts/requirements.txt), installed with hash checking in CI;
  2. the REST service on its current host, then on its old host. Standard
     library only.
Every source is converted to the REST service's row format and goes through
the same transform() and checks.

Exits non-zero (and leaves any existing output file untouched) on any fetch,
parse or validation failure.

Usage:
    python scripts/fetch_stations.py [--out data/stations.json] [--input raw.json|prices.xls] [--patient]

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

# (kind, url): "xls" = Geoportal spreadsheet, "rest" = REST service JSON.
SOURCES = [
    ("xls", "https://geoportalgasolineras.es/geoportal/resources/files/preciosEESS_es.xls"),
    ("rest", "https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/"),
    ("rest", "https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/"),
]
MAX_DOWNLOAD = 60 * 1024 * 1024   # refuse absurdly large responses
XLS_MAGIC = bytes.fromhex("d0cf11e0a1b11ae1")   # OLE2 container (.xls)
USER_AGENT = "cheap-fuel-finder/1.0 (static site data job)"
TIMEOUT_S = 180
# Seconds to wait between attempts at the spreadsheet (so N waits = N+1 attempts).
# The REST hosts are the last resort and get one attempt each: from GitHub the
# current one only ever times out, after ~2 minutes.
XLS_WAITS = (5,)
XLS_WAITS_PATIENT = (300, 600, 1200)   # --patient: ride out outages of up to ~35 min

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

# Spreadsheet column -> REST field. The spreadsheet has no station ID (IDEESS).
XLS_COLUMNS = {
    "Provincia": F_PROVINCE,
    "Municipio": F_MUNICIPALITY,
    "Localidad": F_LOCALITY,
    "Dirección": F_ADDRESS,
    "Longitud": F_LON,
    "Latitud": F_LAT,
    "Precio gasolina 95 E5": F_G95,
    "Precio gases licuados del petróleo": F_LPG,
    "Rótulo": F_BRAND,
    "Horario": F_HOURS,
}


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


def fetch_raw(xls_waits=XLS_WAITS):
    errors = []
    ctx = tls_context()
    for kind, url in SOURCES:
        if kind == "xls" and not have_xlrd():
            errors.append(f"{url}: skipped, xlrd is not installed")
            log(f"skip {url}: xlrd is not installed (pip install -r scripts/requirements.txt)")
            continue
        waits = xls_waits if kind == "xls" else ()
        for attempt in range(1, len(waits) + 2):
            try:
                log(f"GET {url} (attempt {attempt})")
                accept = "application/vnd.ms-excel" if kind == "xls" else "application/json"
                req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=TIMEOUT_S, context=ctx) as resp:
                    if resp.status != 200:
                        raise DataError(f"HTTP {resp.status}")
                    ctype = resp.headers.get("Content-Type", "")
                    if kind == "rest" and "json" not in ctype:
                        raise DataError(f"unexpected Content-Type {ctype!r}")
                    body = resp.read(MAX_DOWNLOAD + 1)
                if len(body) > MAX_DOWNLOAD:
                    raise DataError("response too large")
                log(f"  got {len(body):,} bytes")
                return parse_body(body)
            except (urllib.error.URLError, TimeoutError, OSError, ValueError, DataError) as e:
                errors.append(f"{url} #{attempt}: {e}")
                log(f"  failed: {e}")
                if attempt <= len(waits):
                    log(f"  retrying in {waits[attempt - 1]} s")
                    time.sleep(waits[attempt - 1])
    raise DataError("all sources failed:\n  " + "\n  ".join(errors))


# --------------------------------------------------------------------------- parse

def parse_body(body):
    """Raw bytes from any source -> REST-shaped dict (see xls_to_rest)."""
    if body[:8] == XLS_MAGIC:
        return xls_to_rest(body)
    return json.loads(body.decode("utf-8-sig"))


def have_xlrd():
    try:
        import xlrd  # noqa: F401
        return True
    except ImportError:
        return False


def norm_header(s):
    return " ".join(str(s).split()).casefold()


def xls_to_rest(body):
    """Convert the Geoportal spreadsheet to the REST service's shape:
    {"Fecha", "ResultadoConsulta", "ListaEESSPrecio": [rows keyed by REST field names]}.
    Rows before the header hold "Fecha:" and notes; the header row starts with
    "Provincia". Fails if any expected column is missing or renamed."""
    try:
        import xlrd  # only needed for this source; see scripts/requirements.txt
    except ImportError:
        raise DataError("xlrd is not installed (pip install -r scripts/requirements.txt)")
    try:
        book = xlrd.open_workbook(file_contents=body, on_demand=True)
        sheet = book.sheet_by_index(0)
    except Exception as e:  # xlrd raises its own error types for corrupt files
        raise DataError(f"unreadable spreadsheet: {e}")

    fecha, header_row = None, None
    for r in range(min(sheet.nrows, 15)):
        first = norm_header(sheet.cell_value(r, 0))
        if first == "fecha:" and sheet.ncols > 1:
            fecha = str(sheet.cell_value(r, 1)).strip()
        elif first == "provincia":
            header_row = r
            break
    if header_row is None:
        raise DataError("spreadsheet header row not found")
    if not fecha:
        raise DataError("spreadsheet date not found")

    headers = [norm_header(h) for h in sheet.row_values(header_row)]
    cols = {}
    for name, field in XLS_COLUMNS.items():
        hits = [i for i, h in enumerate(headers) if h == norm_header(name)]
        if len(hits) != 1:
            raise DataError(f"spreadsheet column {name!r} {'missing' if not hits else 'repeated'} (renamed upstream?)")
        cols[field] = hits[0]

    def cell(v):
        # Cells are text ("1,399"); a numeric cell is passed on as its value.
        return v.strip() if isinstance(v, str) else ("" if v == "" else repr(float(v)))

    rows = []
    for r in range(header_row + 1, sheet.nrows):
        values = sheet.row_values(r)
        if not any(str(v).strip() for v in values):
            continue
        rows.append({field: cell(values[i]) if i < len(values) else "" for field, i in cols.items()})
    return {"Fecha": fecha, "ResultadoConsulta": "OK", "ListaEESSPrecio": rows}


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
    """'01/12/2026 1:19:37' or '22/12/2026 18:00' (Madrid local) -> ISO 8601 with offset."""
    naive = None
    for fmt in ("%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M"):
        try:
            naive = dt.datetime.strptime(s.strip(), fmt)
            break
        except (AttributeError, ValueError):
            pass
    if naive is None:
        raise DataError(f"bad Fecha {s!r}")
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
    # (F_ID is optional: the spreadsheet source has no station IDs.)
    required = [F_BRAND, F_ADDRESS, F_PROVINCE, F_HOURS, F_LAT, F_LON, F_G95, F_LPG]
    for f in required:
        missing = sum(1 for r in rows if f not in r)
        if missing > len(rows) * MAX_BAD_ROW_RATIO:
            raise DataError(f"field {f!r} missing in {missing} rows (renamed upstream?)")

    out, bad, no_fuel, bad_coords, seen = [], 0, 0, 0, set()
    for r in rows:
        try:
            sid = str(r.get(F_ID) or "").strip()
            lat = parse_num(r[F_LAT])
            lon = parse_num(r[F_LON])
            g95 = parse_num(r[F_G95])
            lpg = parse_num(r[F_LPG])
        except (KeyError, ValueError, AttributeError, TypeError):
            bad += 1
            continue
        if sid and sid in seen:   # a repeated station ID (REST source only)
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
        if sid:
            seen.add(sid)
        out.append({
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

    # Same order whatever the source (the spreadsheet has no IDs).
    out.sort(key=lambda s: (s["p"], s["t"], s["a"], s["lat"], s["lon"]))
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
    ap.add_argument("--patient", action="store_true",
                    help="if the spreadsheet fails, keep retrying it for about 35 minutes (scheduled runs)")
    args = ap.parse_args(argv)
    try:
        if args.input:
            with open(args.input, "rb") as f:
                raw = parse_body(f.read())
        else:
            raw = fetch_raw(XLS_WAITS_PATIENT if args.patient else XLS_WAITS)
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
