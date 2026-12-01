/* Cheap fuel finder — runs entirely in the browser.
 * Security: all dataset / third-party text is inserted with textContent or
 * DOM APIs, never innerHTML. The user's position never leaves the page. */
(function () {
  'use strict';

  var DATA_URL = 'data/stations.json';
  var NEAREST_N = 10;
  var PAGE_SIZE = 30;
  var STALE_MS = 3 * 60 * 60 * 1000;
  var FUELS = { g95: 'Gasolina 95', lpg: 'GLP' };
  var PREFS_KEY = 'cff-prefs';

  var state = {
    stations: [],
    dist: null,          // Float64Array of km from the user, same index as stations
    pos: null,           // {lat, lon}
    fuel: 'g95',
    radius: 10,
    lpgOnly: false,
    tab: 'cheap',
    cheapShown: PAGE_SIZE,
    picking: false,
    tiers: new Map(),    // station index -> 'cheap' | 'mid' | 'exp' (within radius)
    cheap: [],           // indices sorted by price within radius
    near: []             // indices of nearest N
  };

  // ------------------------------------------------------------------ helpers
  var $ = function (id) { return document.getElementById(id); };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var nfPrice = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  var nfKm1 = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });
  var nfKm0 = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 0 });

  function fmtPrice(p) { return nfPrice.format(p) + ' €'; }
  function fmtDist(km) {
    if (km < 1) return Math.round(km * 1000 / 10) * 10 + ' m';
    return (km < 10 ? nfKm1 : nfKm0).format(km) + ' km';
  }

  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371.0088, rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function setStatus(msg, warn) {
    var s = $('status');
    s.textContent = msg || '';
    s.classList.toggle('warn', !!warn);
  }

  function loadPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (p.fuel in FUELS) state.fuel = p.fuel;
      if (p.radius >= 1 && p.radius <= 50) state.radius = Math.round(p.radius);
      state.lpgOnly = !!p.lpgOnly;
    } catch (e) { /* ignore */ }
  }
  function savePrefs() {
    // Only UI preferences are stored — never the location.
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ fuel: state.fuel, radius: state.radius, lpgOnly: state.lpgOnly }));
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ map
  var map = L.map('map', { zoomControl: true }).setView([40.2, -3.6], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).addTo(map);
  // Keep Leaflet in sync when the layout changes (rotation, desktop/mobile switch).
  if ('ResizeObserver' in window) {
    new ResizeObserver(function () { map.invalidateSize(); }).observe($('map'));
  }

  // chunkedLoading stays off: chunked (asynchronous) adds can interleave with
  // the moves between the two cluster groups below and corrupt their state.
  var cluster = L.markerClusterGroup({
    chunkedLoading: false,
    // No cluster split/merge animations: they move markers around and restore
    // them ~300 ms later, and when we regroup markers in the meantime the restore
    // throws inside markercluster, leaving it stuck "animating" and showing stale
    // bubbles. The map's own zoom animation is unaffected.
    animate: false,
    // Keep clustering at every zoom (instead of disableClusteringAtZoom) so that
    // stations at the same spot never hide each other: at max zoom a tap on the
    // bubble spreads them out ("spiderfy").
    maxClusterRadius: function (z) { return z >= 15 ? 20 : 50; },
    showCoverageOnHover: false,
    iconCreateFunction: function (c) {
      var n = c.getChildCount();
      var size = n < 50 ? 34 : n < 500 ? 42 : 50;
      var div = el('div', null, String(n));
      return L.divIcon({ html: div, className: 'cl', iconSize: L.point(size, size) });
    }
  });
  map.addLayer(cluster);

  var markers = [];
  var userMarker = null, radiusCircle = null;
  var baseIcons = {};

  function baseIcon(lpg) {
    var key = lpg ? 'l' : 'n';
    if (!baseIcons[key]) {
      baseIcons[key] = L.divIcon({ className: 'mk' + (lpg ? ' mk-lpg' : ''), iconSize: [12, 12] });
    }
    return baseIcons[key];
  }

  // Price label: [price (+n)] with an attached purple "GLP" tail when the
  // station(s) sell LPG. The tail is omitted while LPG is the selected fuel,
  // since every priced station then has it.
  // Price label: price (+n). Stations that also sell LPG get a purple "G"
  // corner badge, kept outside the price so it isn't read as "this is the LPG
  // price". Omitted while LPG is the selected fuel (every station has it then).
  function priceLabel(cls, tier, price, extra, lpg) {
    var span = el('span', 'mkp ' + cls + ' tier-' + tier, nfPrice.format(price));
    if (extra) span.appendChild(el('small', null, extra));
    if (lpg && state.fuel !== 'lpg') {
      var badge = el('b', 'mkp-badge', 'G');
      badge.title = 'También tiene GLP';
      span.appendChild(badge);
    }
    return L.divIcon({ html: span, className: 'mkp-wrap', iconSize: [0, 0] });
  }

  function priceIcon(s, tier) {
    return priceLabel('', tier, s[state.fuel], null, s.lpg != null);
  }

  function buildMarkers() {
    markers = state.stations.map(function (s, i) {
      var m = L.marker([s.lat, s.lon], { icon: baseIcon(s.lpg != null), title: s.b });
      m._idx = i;
      m._key = 'b';
      m.bindPopup(function (layer) {
        var wrap = el('div', 'popup');
        wrap.appendChild(card(layer._idx, true));
        return wrap;
      }, { maxWidth: 300, minWidth: 220, autoPanPaddingTopLeft: [52, 10], autoPanPaddingBottomRight: [10, 10] });
      return m;
    });
    refreshMarkerSet();
  }

  // Stations inside the radius are shown as coloured price labels in their own
  // cluster group (priceLayer), whose bubbles show the cheapest price inside.
  // Everything else lives in the plain blue cluster group.
  var priceLayer = L.markerClusterGroup({
    animate: false,   // see the blue cluster group above
    maxClusterRadius: 60,   // labels are ~70-95 px wide; smaller radii let them overlap
    showCoverageOnHover: false,
    iconCreateFunction: function (c) {
      var kids = c.getAllChildMarkers(), best = null, allLpg = true;
      kids.forEach(function (m) {
        if (state.stations[m._idx].lpg == null) allLpg = false;
        var p = state.stations[m._idx][state.fuel];
        if (p != null && (best == null || p < best.p)) best = { p: p, tier: state.tiers.get(m._idx) || 'exp' };
      });
      // A marker group only ever holds priced stations, so best is always set;
      // fall back to a neutral bubble rather than a misleading price.
      if (best && kids.length === 1) {
        // Shouldn't happen, but never show a "+0" bubble.
        return priceLabel('', best.tier, best.p, null, allLpg);
      }
      if (!best) {
        var none = el('span', 'mkp mkp-cl mkp-none', String(kids.length));
        return L.divIcon({ html: none, className: 'mkp-wrap', iconSize: [0, 0] });
      }
      return priceLabel('mkp-cl', best.tier, best.p, ' +' + (kids.length - 1), allLpg);
    }
  });
  map.addLayer(priceLayer);

  // With GLP selected only LPG stations are shown, whatever the checkbox
  // preference (state.lpgOnly) says for Gasolina 95.
  function lpgFilterOn() { return state.fuel === 'lpg' || state.lpgOnly; }
  function visible(i) { return !lpgFilterOn() || state.stations[i].lpg != null; }

  // A marker must never be in both groups at once: always take it out of its
  // old group before adding it to the new one (clearLayers() on a group also
  // detaches markers it still lists, even if they were re-added elsewhere).
  function refreshMarkerSet() {
    var clustered = [], priced = [];
    markers.forEach(function (m) {
      if (!visible(m._idx)) return;
      (m._priced ? priced : clustered).push(m);
    });
    priceLayer.clearLayers();
    cluster.clearLayers();
    cluster.addLayers(clustered);
    priceLayer.addLayers(priced);
  }

  var Z = { cheap: 300, mid: 200, exp: 100 };
  function refreshMarkerIcons() {
    var f = state.fuel, toCluster = [], fromCluster = [], changed = false;
    for (var i = 0; i < markers.length; i++) {
      var s = state.stations[i], m = markers[i];
      var tier = state.tiers.get(i);
      var key = tier ? 'p' + tier + f : 'b';
      if (key === m._key) continue;
      changed = true;
      m._key = key;
      var priced = !!tier;
      if (priced !== !!m._priced && visible(i)) (priced ? fromCluster : toCluster).push(m);
      m._priced = priced;
      m.setIcon(tier ? priceIcon(s, tier) : baseIcon(s.lpg != null));
      m.setZIndexOffset(tier ? Z[tier] : 0);
    }
    if (!changed) return;
    // 1) empty the price group, 2) move markers in/out of the blue group,
    // 3) refill the price group (also recomputes the "cheapest" bubbles).
    priceLayer.clearLayers();
    if (fromCluster.length) cluster.removeLayers(fromCluster);
    if (toCluster.length) cluster.addLayers(toCluster);
    priceLayer.addLayers(markers.filter(function (m) { return m._priced && visible(m._idx); }));
  }

  // ------------------------------------------------------------------ position
  function setPosition(lat, lon, label, warn) {
    state.pos = { lat: lat, lon: lon };
    state.cheapShown = PAGE_SIZE;
    var st = state.stations, d = new Float64Array(st.length);
    for (var i = 0; i < st.length; i++) d[i] = haversine(lat, lon, st[i].lat, st[i].lon);
    state.dist = d;

    if (!userMarker) {
      // An HTML marker (not an SVG circleMarker): SVG layers are scaled during
      // zoom animations, which made the dot balloon after big zoom jumps.
      userMarker = L.marker([lat, lon], {
        icon: L.divIcon({ className: 'me', iconSize: [18, 18] }),
        interactive: false, keyboard: false, zIndexOffset: 1000
      }).addTo(map);
      radiusCircle = L.circle([lat, lon], {
        radius: state.radius * 1000, color: '#1e88e5', weight: 2, fillOpacity: 0.06, interactive: false
      }).addTo(map);
    } else {
      userMarker.setLatLng([lat, lon]);
      radiusCircle.setLatLng([lat, lon]);
    }
    setPicking(false);
    setStatus(label, warn);
    update(true);
  }

  function setPicking(on) {
    state.picking = on;
    $('btn-pick').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('map').classList.toggle('picking', on);
    if (on) setStatus('Toca el mapa para fijar tu posición.');
  }

  function locate() {
    if (!('geolocation' in navigator)) {
      setPicking(true);
      setStatus('Tu navegador no permite obtener la ubicación. Toca el mapa o busca una localidad.', true);
      return;
    }
    setStatus('Obteniendo ubicación…');
    navigator.geolocation.getCurrentPosition(function (p) {
      var acc = Math.round(p.coords.accuracy);
      setPosition(p.coords.latitude, p.coords.longitude,
        'Usando tu ubicación (precisión ±' + acc + ' m).', acc > 2000);
    }, function (err) {
      setPicking(true);
      var msg = err.code === 1
        ? 'Permiso de ubicación denegado. Toca el mapa o busca una localidad.'
        : 'No se pudo obtener la ubicación. Toca el mapa o busca una localidad.';
      setStatus(msg, true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  map.on('click', function (e) {
    if (!state.stations.length) return;
    if (state.picking || !state.pos) {
      setPosition(e.latlng.lat, e.latlng.lng, 'Posición elegida en el mapa.');
    }
  });

  // ------------------------------------------------------------------ compute
  function compute() {
    var st = state.stations, d = state.dist, f = state.fuel, r = state.radius;
    var inR = [], sellers = [];
    for (var i = 0; i < st.length; i++) {
      if (st[i][f] == null) continue;
      sellers.push(i);
      if (d[i] <= r) inR.push(i);
    }
    inR.sort(function (a, b) { return (st[a][f] - st[b][f]) || (d[a] - d[b]); });
    sellers.sort(function (a, b) { return d[a] - d[b]; });

    var tiers = new Map(), n = inR.length;
    if (n) {
      var q1 = st[inR[Math.floor((n - 1) / 3)]][f];
      var q2 = st[inR[Math.floor(2 * (n - 1) / 3)]][f];
      inR.forEach(function (i) {
        var p = st[i][f];
        tiers.set(i, p <= q1 ? 'cheap' : p <= q2 ? 'mid' : 'exp');
      });
    }
    state.cheap = inR;
    state.near = sellers.slice(0, NEAREST_N);
    state.tiers = tiers;
  }

  var pending = false, pendingFit = false, needMarkerSet = false;
  function update(fit) {
    pendingFit = pendingFit || !!fit;
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () {
      pending = false;
      if (state.pos) {
        compute();
        radiusCircle.setRadius(state.radius * 1000);
      } else {
        state.cheap = []; state.near = []; state.tiers = new Map();
      }
      // Regroup markers first, then start any zoom, so the two never overlap.
      refreshMarkerIcons();
      if (needMarkerSet && markers.length) { needMarkerSet = false; refreshMarkerSet(); }
      renderLists();
      if (state.pos && pendingFit) {
        var b = L.latLng(state.pos.lat, state.pos.lon).toBounds(state.radius * 2000);
        map.fitBounds(b, { padding: [10, 10] });
      }
      pendingFit = false;
    });
  }

  // ------------------------------------------------------------------ rendering
  function card(i, inPopup) {
    var s = state.stations[i], f = state.fuel, other = f === 'g95' ? 'lpg' : 'g95';
    var tier = state.tiers.get(i);
    var li = el(inPopup ? 'div' : 'li', 'card' + (tier ? ' tier-' + tier : ''));

    var main = el('div', 'card-main');
    var head = el('div', 'card-head');
    var brand = el('span', 'brand', s.b || 'Sin rótulo');
    if (s.lpg != null && f !== 'lpg') brand.appendChild(el('span', 'badge', 'GLP'));
    head.appendChild(brand);
    if (s[f] != null) {
      var price = el('span', 'price', fmtPrice(s[f]));
      price.appendChild(el('small', null, '/L'));
      head.appendChild(price);
    } else {
      head.appendChild(el('span', 'price', 'Sin ' + FUELS[f]));
    }
    main.appendChild(head);
    main.appendChild(el('div', 'addr', s.a));
    main.appendChild(el('div', 'town', s.t + (s.p && s.p !== s.t ? ' (' + s.p + ')' : '')));

    var meta = el('div', 'meta');
    if (state.dist) meta.appendChild(el('span', 'dist', fmtDist(state.dist[i])));
    if (s.h) meta.appendChild(el('span', 'hours', '🕒 ' + s.h));
    if (s[other] != null) meta.appendChild(el('span', 'other', FUELS[other] + ' ' + fmtPrice(s[other])));
    // In GLP mode, say explicitly when a station has no Gasolina 95 (rare, ~2%),
    // so a missing price isn't mistaken for missing data. Not shown in 95 mode,
    // where ~90% of stations have no GLP and the line would be noise.
    else if (f === 'lpg') meta.appendChild(el('span', 'other other-none', 'Sin ' + FUELS[other]));
    main.appendChild(meta);
    li.appendChild(main);

    var actions = el('div', 'card-actions');
    var go = el('button', 'btn go', 'Ir');
    go.type = 'button';
    go.setAttribute('aria-label', 'Ir a ' + (s.b || 'la gasolinera'));
    go.addEventListener('click', function (ev) { ev.stopPropagation(); openGo(i); });
    actions.appendChild(go);
    if (!inPopup) {
      var show = el('button', 'btn btn-ghost', 'Mapa');
      show.type = 'button';
      show.setAttribute('aria-label', 'Ver ' + (s.b || 'gasolinera') + ' en el mapa');
      show.addEventListener('click', function () { showOnMap(i); });
      actions.appendChild(show);
    }
    li.appendChild(actions);
    return li;
  }

  function renderLists() {
    var fuel = FUELS[state.fuel];
    $('tab-cheap').textContent = 'Más baratas' + (state.pos ? ' (' + state.cheap.length + ')' : '');

    var cheapBox = $('list-cheap'), nearBox = $('list-near');
    cheapBox.replaceChildren();
    nearBox.replaceChildren();

    if (!state.stations.length) return;
    if (!state.pos) {
      var msg = 'Indica tu ubicación para ver las gasolineras cercanas.';
      cheapBox.appendChild(el('p', 'empty', msg));
      nearBox.appendChild(el('p', 'empty', msg));
      return;
    }

    if (!state.cheap.length) {
      cheapBox.appendChild(el('p', 'empty',
        'No hay gasolineras con ' + fuel + ' en ' + state.radius + ' km. Aumenta el radio o mira las más cercanas.'));
    } else {
      var ol = el('ol');
      state.cheap.slice(0, state.cheapShown).forEach(function (i) { ol.appendChild(card(i, false)); });
      cheapBox.appendChild(ol);
      var rest = state.cheap.length - state.cheapShown;
      if (rest > 0) {
        var more = el('button', 'btn btn-ghost more', 'Mostrar más (' + rest + ' restantes)');
        more.type = 'button';
        more.addEventListener('click', function () { state.cheapShown += PAGE_SIZE; renderLists(); });
        cheapBox.appendChild(more);
      }
    }

    var ol2 = el('ol');
    state.near.forEach(function (i) { ol2.appendChild(card(i, false)); });
    nearBox.appendChild(ol2);
  }

  function showOnMap(i) {
    var m = markers[i];
    if (state.fuel !== 'lpg' && state.lpgOnly && state.stations[i].lpg == null) {
      $('lpg-only').checked = false;
      state.lpgOnly = false;
      savePrefs();
      refreshMarkerSet();
    }
    $('map').scrollIntoView({ behavior: 'smooth', block: 'start' });
    (m._priced ? priceLayer : cluster).zoomToShowLayer(m, function () { m.openPopup(); });
  }

  function setTab(tab) {
    state.tab = tab;
    var cheap = tab === 'cheap';
    $('tab-cheap').setAttribute('aria-selected', String(cheap));
    $('tab-near').setAttribute('aria-selected', String(!cheap));
    $('list-cheap').hidden = !cheap;
    $('list-near').hidden = cheap;
  }

  // ------------------------------------------------------------------ navigation dialog
  var isAndroid = /Android/i.test(navigator.userAgent);
  var isApple = /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent);

  function navLink(label, href, primary) {
    var a = el('a', 'btn' + (primary ? '' : ' btn-ghost'), label);
    a.href = href;
    if (/^https:/.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    a.addEventListener('click', function () { setTimeout(function () { $('go-dialog').close(); }, 300); });
    return a;
  }

  function openGo(i) {
    var s = state.stations[i];
    var ll = s.lat + ',' + s.lon;
    $('go-title').textContent = s.b || 'Gasolinera';
    $('go-addr').textContent = s.a + ', ' + s.t;
    var box = $('go-links');
    box.replaceChildren();
    box.appendChild(navLink('Google Maps', 'https://www.google.com/maps/dir/?api=1&destination=' + ll, true));
    box.appendChild(navLink('Waze', 'https://waze.com/ul?ll=' + ll + '&navigate=yes'));
    if (isApple) box.appendChild(navLink('Apple Maps', 'https://maps.apple.com/?daddr=' + ll));
    if (isAndroid) box.appendChild(navLink('Otra app…', 'geo:' + ll + '?q=' + ll + '(' + encodeURIComponent(s.b || 'Gasolinera') + ')'));
    var dlg = $('go-dialog');
    if (map.closePopup) map.closePopup();
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  $('go-close').addEventListener('click', function () { $('go-dialog').close(); });
  $('go-dialog').addEventListener('click', function (e) {
    if (e.target === e.currentTarget) e.currentTarget.close(); // tap on backdrop
  });

  // ------------------------------------------------------------------ town search (Nominatim)
  var lastSearch = 0, searchCache = new Map();

  function nominatim(q) {
    if (searchCache.has(q)) return Promise.resolve(searchCache.get(q));
    var wait = Math.max(0, lastSearch + 1100 - Date.now()); // policy: max 1 request/second
    return new Promise(function (r) { setTimeout(r, wait); }).then(function () {
      lastSearch = Date.now();
      var url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=es&featureType=city&accept-language=es&q=' +
        encodeURIComponent(q);
      return fetch(url, { headers: { Accept: 'application/json' } });
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var res = (Array.isArray(j) ? j : []).map(function (x) {
        return { name: String(x.display_name || ''), lat: parseFloat(x.lat), lon: parseFloat(x.lon) };
      }).filter(function (x) { return isFinite(x.lat) && isFinite(x.lon); });
      searchCache.set(q, res);
      return res;
    });
  }

  function choosePlace(p) {
    $('search-results').hidden = true;
    setPosition(p.lat, p.lon, 'Cerca de: ' + p.name.split(',').slice(0, 2).join(','));
  }

  $('search').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = $('search-q').value.trim();
    if (q.length < 2 || !state.stations.length) return;
    var box = $('search-results');
    setStatus('Buscando…');
    nominatim(q).then(function (res) {
      box.replaceChildren();
      if (!res.length) { box.hidden = true; setStatus('No se encontró "' + q + '".', true); return; }
      if (res.length === 1) { choosePlace(res[0]); return; }
      res.forEach(function (p) {
        var li = el('li'), b = el('button', null, p.name);
        b.type = 'button';
        b.addEventListener('click', function () { choosePlace(p); });
        li.appendChild(b);
        box.appendChild(li);
      });
      box.hidden = false;
      setStatus('Elige un resultado:');
    }).catch(function () {
      setStatus('La búsqueda no está disponible ahora mismo. Toca el mapa para fijar tu posición.', true);
    });
  });

  // ------------------------------------------------------------------ controls
  // Caption on the map saying which fuel the price labels refer to.
  var FuelCaption = L.Control.extend({
    options: { position: 'topright' },
    onAdd: function () {
      var div = el('div', 'fuel-cap');
      L.DomEvent.disableClickPropagation(div);
      return div;
    }
  });
  var fuelCaption = new FuelCaption().addTo(map);
  function updateFuelCaption() {
    var div = fuelCaption.getContainer();
    div.textContent = 'Precios: ' + FUELS[state.fuel];
    div.classList.toggle('is-lpg', state.fuel === 'lpg');
  }

  function syncControls() {
    updateFuelCaption();
    document.querySelector('input[name="fuel"][value="' + state.fuel + '"]').checked = true;
    $('radius').value = state.radius;
    $('radius-val').textContent = state.radius + ' km';
    syncLpgCheckbox();
  }

  function syncLpgCheckbox() {
    var box = $('lpg-only'), forced = state.fuel === 'lpg';
    box.checked = lpgFilterOn();
    box.disabled = forced;
    box.closest('label').classList.toggle('forced', forced);
    box.closest('label').title = forced ? 'Con GLP seleccionado solo se muestran gasolineras con GLP' : '';
  }

  document.querySelectorAll('input[name="fuel"]').forEach(function (r) {
    r.addEventListener('change', function () {
      state.fuel = r.value;
      state.cheapShown = PAGE_SIZE;
      updateFuelCaption();
      syncLpgCheckbox();
      savePrefs();
      needMarkerSet = true;   // the LPG filter may have changed with the fuel
      update(false);
    });
  });
  $('radius').addEventListener('input', function () {
    state.radius = parseInt(this.value, 10);
    $('radius-val').textContent = state.radius + ' km';
    state.cheapShown = PAGE_SIZE;
    update(false);
  });
  $('radius').addEventListener('change', function () { savePrefs(); update(true); });
  $('lpg-only').addEventListener('change', function () {
    state.lpgOnly = this.checked;
    savePrefs();
    if (markers.length) refreshMarkerSet();
  });
  $('btn-gps').addEventListener('click', locate);
  $('btn-pick').addEventListener('click', function () { setPicking(!state.picking); });
  $('tab-cheap').addEventListener('click', function () { setTab('cheap'); });
  $('tab-near').addEventListener('click', function () { setTab('near'); });

  // ------------------------------------------------------------------ boot
  function showUpdated(iso) {
    var u = $('updated'), t = new Date(iso);
    if (isNaN(t)) { u.textContent = 'Fecha de precios desconocida'; return; }
    var txt = new Intl.DateTimeFormat('es-ES', {
      dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid'
    }).format(t);
    var stale = Date.now() - t.getTime() > STALE_MS;
    u.textContent = 'Precios actualizados: ' + txt + (stale ? ' (pueden no estar al día)' : '');
    u.classList.toggle('stale', stale);
  }

  loadPrefs();
  syncControls();
  renderLists();

  fetch(DATA_URL, { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function (data) {
      if (!data || !Array.isArray(data.s) || !data.s.length) throw new Error('datos vacíos');
      state.stations = data.s;
      showUpdated(data.updated);
      buildMarkers();
      renderLists();
      locate();
    })
    .catch(function (err) {
      var u = $('updated');
      u.textContent = 'No se pudieron cargar los precios (' + err.message + ').';
      u.classList.add('error');
    });
})();
