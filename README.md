# Gasolina barata cerca

A small static website that uses your location to show nearby fuel stations in Spain and the
cheapest ones within a chosen radius, for **Gasolina 95 (E5)** or **GLP (LPG)**. It runs entirely
in the browser and is hosted for free on GitHub Pages: no backend, no database, no API keys.

## How it works

```
Ministry REST API ──(GitHub Action, 2x/day)──► scripts/fetch_stations.py ──► data/stations.json
                                                                              │
         GitHub Pages ◄── upload-pages-artifact + deploy-pages ◄── index.html, css/, js/, vendor/, data/
                │
                ▼
   Browser: loads stations.json, gets your position, computes distances locally
```

1. **Data pipeline** — `.github/workflows/deploy.yml` runs twice a day (06:17 and 14:17 UTC), on manual
   dispatch, and on every push to `main`. It runs `scripts/fetch_stations.py`, which:
   - downloads the full station list (~11,500 stations) from the first Ministry source that works:
     1. the Geoportal's spreadsheet of all stations,
        `geoportalgasolineras.es/geoportal/resources/files/preciosEESS_es.xls` (about 8 MB,
        regenerated every hour). It's read with [xlrd](https://pypi.org/project/xlrd/), the
        script's only dependency, pinned in `scripts/requirements.txt` and installed in CI with
        `pip install --require-hashes`. The script checks that every column it uses is still there
        under the expected name;
     2. the REST service (about 12 MB of JSON) on its current host,
        `energia.serviciosmin.gob.es/ServiciosRESTCarburantes/…/EstacionesTerrestres/`;
     3. the same service on its old host, `sedeaplicaciones.minetur.gob.es`.

     Since December 2026 the old host answers 503 and GitHub's runners can't connect to the current
     one (only that server rejects them), which is why the spreadsheet comes first. Every source is
     converted to the same rows and goes through the same checks;
   - converts decimal commas to numbers and empty strings to `null`, drops stations that sell
     neither fuel or have invalid coordinates, and rounds coordinates to 5 decimals;
   - writes a compact `data/stations.json` (~1.9 MB, ~420 KB gzipped) with the source timestamp.

   If the fetch, parsing or any sanity check fails (fewer than 10,000 stations, more than 5% bad
   rows, missing/renamed fields, too few prices…), the script exits with an error:
   - on a **scheduled** run, the spreadsheet is retried after 5, 10 and 20 minutes (`--patient`),
     to ride out short outages. If it still fails, **the job fails and nothing is deployed** — the
     previously published site and data stay online. GitHub emails you about the failed run;
   - on a **push or manual** run, the workflow does no long retries and, if the fetch fails,
     redeploys the `data/stations.json` that is live on the site (with a warning in the run
     summary), so code changes can still be published. The reused file goes through the same
     "at least 10,000 stations" check.

   The data is **not committed** to the repository; it's generated fresh in every run and shipped
   only inside the Pages artifact.

2. **Frontend** — plain HTML, CSS and JavaScript, no build step. Leaflet and Leaflet.markercluster
   are vendored in `vendor/` (copied from the npm packages, integrity-checked against the npm
   registry). The page:
   - shows "Precios actualizados: …", highlighted with an "Actualizar precios" button if the data
     is more than 26 hours old, i.e. the scheduled updates failed (see below);
   - asks for your position (GPS); if denied, you can tap the map or search for a town (Nominatim);
   - computes haversine distances locally and lists the **cheapest within the radius** (price, then
     distance) and the **10 nearest** stations that sell the selected fuel;
   - colours prices by thirds within the radius (green / amber / red) and marks LPG stations
     (purple squares, and a purple "GLP" tail on price labels);
   - opens navigation in Google Maps, Waze, Apple Maps (Apple devices) or any app (`geo:` on Android).

3. **Route mode ("En ruta")**: you enter an origin and a destination (town search, "📍 Yo" for your
   position, or "Elegir en el mapa" for the destination) and pick how far from the route to look
   (1–10 km, default 3). The page then:
   - asks the public OSRM server run by FOSSGIS (`routing.openstreetmap.de/routed-car/…`) for the
     road route. Only the two coordinates are sent. Requests start only when you press "Buscar ruta",
     are limited to 1 per second, cached, and time out after 20 s. While a road route is shown, the
     map credits FOSSGIS/OSRM and links to "Mejorar el mapa", as its usage policy asks;
   - if that server fails or refuses, falls back to a **straight line** from A to B, drawn dashed,
     with a warning that distances are measured to that line, not to the road;
   - measures, in the browser, each station's distance to the route and its km along it. Route
     segments are indexed in a 10 km grid, so each station only checks the parts of the route near
     it. The distance to the route is a straight-line distance, not the real detour by road;
   - lists the stations in the corridor that sell the selected fuel: **"Más baratas"** (price, then
     position on the route) and **"En orden de ruta"** ("km 145 · a 1,2 km de la ruta"). "Empezar
     desde" sets where the route-order list starts: **Origen** (km 0 forwards), **Mitad** (closest
     to the halfway point first) or **Destino** (from the end backwards, "faltan 12 km");
   - colours prices by thirds within the corridor, and draws the route, the A/B pins and the
     corridor (a translucent band as wide as the corridor at the current zoom);
   - in the "Ir" dialog, adds a Google Maps link for the whole trip with the station as a stop
     (A → station → B), as well as the usual link to the station alone.

   Not saved: the origin, destination and route. The mode, the corridor width and the list start are
   remembered with the other preferences.

### Updating prices from the browser

When the newest prices the page has are more than 26 hours old, the header shows **"Actualizar
precios (~12 MB)"**. Pressing it makes the visitor's browser download the full list straight from
`energia.serviciosmin.gob.es` (its server allows requests from any website), with a progress bar.
The page then:

- converts it with `transformRaw()` in `js/app.js`, which mirrors `transform()` in
  `scripts/fetch_stations.py` — same fields, limits and sanity checks (keep both in step). If
  anything fails, the current prices stay and a message says why;
- saves the compact result (~1.9 MB) in the browser's IndexedDB and redraws the map and lists,
  keeping the position, route and settings;
- on every visit, uses whichever is newer: the published `stations.json` or the saved copy.

It only happens on a button press: it's about 12 MB (the server doesn't compress it; 4–9 s on a
fast connection) and it's the one moment the visitor's IP address reaches the Ministry. The
location is never sent.

### Data format (`data/stations.json`)

```json
{"updated": "2026-12-22T18:00:00+01:00", "count": 11010,
 "s": [{"b": "REPSOL", "a": "AVENIDA CASTILLA LA MANCHA, 26", "t": "ABENGIBRE",
        "p": "ALBACETE", "h": "L-D: 07:00-22:00", "lat": 39.21142, "lon": -1.53917,
        "g95": 1.399, "lpg": null}]}
```

`b` brand, `a` address, `t` town, `p` province, `h` opening hours, `g95` / `lpg` price in €/L or `null`.
Stations are sorted by province, town and address. There is no station ID: the spreadsheet source
doesn't have one, and the page doesn't need it.

### Privacy and security

- Your location never leaves the browser: no analytics, no cookies. Only UI preferences (fuel,
  radius, LPG filter, mode, corridor width, list start) are saved in `localStorage`.
- If you use the town search, only the typed text is sent to Nominatim (OpenStreetMap). Requests are
  user-triggered, limited to 1 per second and cached, per the Nominatim usage policy.
- "Actualizar precios" downloads from the Ministry's server, which receives your IP address (not
  your location). The result is kept in this browser's IndexedDB.
- In route mode, the origin and destination coordinates are sent to the FOSSGIS routing server, which
  keeps them in its server log. This only happens when you press "Buscar ruta"; the footer says so.
- All text from the dataset and from Nominatim is inserted with `textContent` / DOM APIs, never
  `innerHTML`. A Content-Security-Policy restricts scripts to the site itself.
- The workflow uses minimal permissions (`contents: read` to build; `pages: write` +
  `id-token: write` only in the deploy job) and Actions pinned to commit SHAs. Dependabot
  (`.github/dependabot.yml`) opens one monthly pull request to bump those pins; nothing changes
  until you merge it.

## Run locally

Requires Python 3.9+. The spreadsheet source also needs xlrd; without it the script skips to the
REST service:

```sh
python -m pip install --require-hashes -r scripts/requirements.txt
python scripts/fetch_stations.py          # writes data/stations.json
python -m http.server 8000 --bind 127.0.0.1
```

Open <http://localhost:8000>. Browsers allow geolocation on `localhost`; to test GPS on a phone
you need HTTPS (e.g. the deployed GitHub Pages site).

Useful options:

```sh
python scripts/fetch_stations.py --out /tmp/stations.json   # write elsewhere
python scripts/fetch_stations.py --input raw.json           # parse a saved REST response offline
python scripts/fetch_stations.py --input precios.xls        # …or a saved spreadsheet
python scripts/fetch_stations.py --patient                  # retry the spreadsheet for ~35 min
```

## Deploy on GitHub Pages

1. Push this repository to GitHub (branch `main`).
2. In the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Go to **Actions → "Update prices and deploy" → Run workflow** for the first deployment (or just
   push to `main`). The site URL appears in the run summary and under Settings → Pages.

After that, prices refresh twice a day automatically.

Notes:
- GitHub may start scheduled runs late (even by hours), and **disables scheduled workflows after 60
  days without repository activity** — re-enable it from the Actions tab (or push a commit).
- The Ministry server only offers TLS ciphers without forward secrecy, which Python excludes by
  default; the script explicitly enables OpenSSL's `DEFAULT` cipher list for it (certificate
  verification stays on).

## Updating the vendored libraries

Download the package tarball from `https://registry.npmjs.org/<name>/<version>`, check it against
the `dist.integrity` value in the registry metadata, and copy `dist/` files into `vendor/<name>/`
(currently `leaflet@1.9.4` and `leaflet.markercluster@1.5.3`).

## Credits

- Data: Ministerio para la Transición Ecológica y el Reto Demográfico — Geoportal de Hidrocarburos.
- Map: © OpenStreetMap contributors. Libraries: Leaflet (BSD-2-Clause), Leaflet.markercluster (MIT).
