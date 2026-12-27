/* Cheap fuel finder — runs entirely in the browser.
 * Security: all dataset / third-party text is inserted with textContent or
 * DOM APIs, never innerHTML. The user's position never leaves the page. */
(function () {
  'use strict';

  var DATA_URL = 'data/stations.json';
  var NEAREST_N = 10;
  var PAGE_SIZE = 30;
  var STALE_MS = 26 * 60 * 60 * 1000;   // updates run twice a day; this allows for a missed or late one
  var FUELS = { g95: 'Gasolina 95', lpg: 'GLP' };
  var PREFS_KEY = 'cff-prefs';
  var MAX_CORRIDOR = 10;   // km; the route corridor slider's maximum

  var state = {
    stations: [],
    dist: null,          // Float64Array of km from the user, same index as stations
    pos: null,           // {lat, lon}
    fuel: 'g95',
    radius: 10,
    lpgOnly: false,
    tab: 'cheap',
    cheapShown: PAGE_SIZE,
    nearShown: PAGE_SIZE, // route mode only ("En orden de ruta" can be long)
    picking: false,
    mode: 'near',        // 'near' (around a point) | 'route' (along A -> B)
    corridor: 3,         // route mode: max km from the route
    routeStart: 'origin', // route mode: where "En orden de ruta" starts: origin | half | dest
    route: null,         // route mode: {coords, km, min, straight, a, b, along, off, lat0}
    pickingDest: false,  // route mode: next map tap sets the destination
    tiers: new Map(),    // station index -> 'cheap' | 'mid' | 'exp' (within radius / corridor)
    cheap: [],           // indices sorted by price within radius / corridor
    near: []             // nearest N, or (route mode) the corridor in route order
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
      if (p.mode === 'near' || p.mode === 'route') state.mode = p.mode;
      if (p.corridor >= 1 && p.corridor <= MAX_CORRIDOR) state.corridor = Math.round(p.corridor);
      if (p.routeStart === 'origin' || p.routeStart === 'half' || p.routeStart === 'dest') state.routeStart = p.routeStart;
    } catch (e) { /* ignore */ }
  }
  function savePrefs() {
    // Only UI preferences are stored — never the location, the route or its ends.
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        fuel: state.fuel, radius: state.radius, lpgOnly: state.lpgOnly,
        mode: state.mode, corridor: state.corridor, routeStart: state.routeStart
      }));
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
      });
      if (state.mode === 'near') radiusCircle.addTo(map);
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
      if (state.mode === 'route') return;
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
      // In route mode the position is only a convenience for "📍 Yo".
      if (state.mode === 'route') { setStatus(''); return; }
      setPicking(true);
      var msg = err.code === 1
        ? 'Permiso de ubicación denegado. Toca el mapa o busca una localidad.'
        : 'No se pudo obtener la ubicación. Toca el mapa o busca una localidad.';
      setStatus(msg, true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  map.on('click', function (e) {
    if (!state.stations.length) return;
    if (state.mode === 'route') {
      if (state.pickingDest) pickDestOnMap(e.latlng.lat, e.latlng.lng);
      return;
    }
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
    state.cheap = inR;
    state.near = sellers.slice(0, NEAREST_N);
    state.tiers = priceTiers(inR);
  }

  // Thirds by price among the given stations (already sorted by price).
  function priceTiers(sorted) {
    var st = state.stations, f = state.fuel, tiers = new Map(), n = sorted.length;
    if (n) {
      var q1 = st[sorted[Math.floor((n - 1) / 3)]][f];
      var q2 = st[sorted[Math.floor(2 * (n - 1) / 3)]][f];
      sorted.forEach(function (i) {
        var p = st[i][f];
        tiers.set(i, p <= q1 ? 'cheap' : p <= q2 ? 'mid' : 'exp');
      });
    }
    return tiers;
  }

  // Route mode: stations selling the fuel within the corridor, by price and in
  // route order (from the origin, from the destination backwards, or closest to
  // the halfway point first, on either side).
  function computeRoute() {
    var st = state.stations, f = state.fuel, r = state.route, w = state.corridor, inR = [];
    for (var i = 0; i < st.length; i++) if (st[i][f] != null && r.off[i] <= w) inR.push(i);
    var along = r.along, half = r.km / 2, order;
    if (state.routeStart === 'dest') order = function (a, b) { return along[b] - along[a]; };
    else if (state.routeStart === 'half') {
      order = function (a, b) { return (Math.abs(along[a] - half) - Math.abs(along[b] - half)) || (along[a] - along[b]); };
    } else order = function (a, b) { return along[a] - along[b]; };
    state.near = inR.slice().sort(order);
    state.cheap = inR.sort(function (a, b) { return (st[a][f] - st[b][f]) || (along[a] - along[b]); });
    state.tiers = priceTiers(state.cheap);
  }

  var pending = false, pendingFit = false, needMarkerSet = false;
  function update(fit) {
    pendingFit = pendingFit || !!fit;
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () {
      pending = false;
      var route = state.mode === 'route';
      if (route && state.route) {
        computeRoute();
      } else if (!route && state.pos) {
        compute();
        radiusCircle.setRadius(state.radius * 1000);
      } else {
        state.cheap = []; state.near = []; state.tiers = new Map();
      }
      // Regroup markers first, then start any zoom, so the two never overlap.
      refreshMarkerIcons();
      if (needMarkerSet && markers.length) { needMarkerSet = false; refreshMarkerSet(); }
      renderLists();
      if (pendingFit) {
        if (route && routeLayers) {
          map.fitBounds(routeLayers.line.getBounds(), { padding: [20, 20] });
        } else if (!route && state.pos) {
          var b = L.latLng(state.pos.lat, state.pos.lon).toBounds(state.radius * 2000);
          map.fitBounds(b, { padding: [10, 10] });
        }
      }
      pendingFit = false;
    });
  }

  // ------------------------------------------------------------------ rendering
  function fmtKm(km) { return (km < 10 ? nfKm1 : nfKm0).format(km); }

  // Position on a route card. Only the "En orden de ruta" list (fromStart)
  // follows the chosen start; the other list and popups show plain km.
  function routeLead(along, fromStart) {
    var total = state.route.km;
    if (fromStart && state.routeStart === 'dest') {
      var left = Math.max(0, total - along);
      return left < 0.5 ? 'en el destino' : 'faltan ' + fmtKm(left) + ' km';
    }
    if (fromStart && state.routeStart === 'half') {
      var d = along - total / 2;
      if (Math.abs(d) < 0.5) return 'en la mitad';
      return fmtKm(Math.abs(d)) + ' km ' + (d > 0 ? 'después' : 'antes') + ' de la mitad';
    }
    return 'km ' + fmtKm(along);
  }

  function inCorridorData(i) {
    return state.mode === 'route' && state.route && state.route.off[i] <= MAX_CORRIDOR;
  }

  function card(i, inPopup, list) {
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
    if (inCorridorData(i)) {
      var r = state.route;
      meta.appendChild(el('span', 'dist', routeLead(r.along[i], list === 'near') + ' · a ' + fmtDist(r.off[i]) + ' de la ruta'));
    } else if (state.mode === 'near' && state.dist) {
      meta.appendChild(el('span', 'dist', fmtDist(state.dist[i])));
    }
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

  // A list of cards with a "Mostrar más" button; shownKey is the state field
  // holding how many are shown.
  function pagedList(box, items, list, shownKey) {
    var ol = el('ol');
    items.slice(0, state[shownKey]).forEach(function (i) { ol.appendChild(card(i, false, list)); });
    box.appendChild(ol);
    var rest = items.length - state[shownKey];
    if (rest > 0) {
      var more = el('button', 'btn btn-ghost more', 'Mostrar más (' + rest + ' restantes)');
      more.type = 'button';
      more.addEventListener('click', function () { state[shownKey] += PAGE_SIZE; renderLists(); });
      box.appendChild(more);
    }
  }

  function renderLists() {
    var fuel = FUELS[state.fuel], route = state.mode === 'route', ready = route ? !!state.route : !!state.pos;
    $('tab-cheap').textContent = 'Más baratas' + (ready ? ' (' + state.cheap.length + ')' : '');
    $('tab-near').textContent = route ? 'En orden de ruta' : 'Más cercanas';
    $('route-start').hidden = !(route && state.route && state.tab === 'near');

    var cheapBox = $('list-cheap'), nearBox = $('list-near');
    cheapBox.replaceChildren();
    nearBox.replaceChildren();

    if (!state.stations.length) return;
    if (!ready) {
      var msg = route ? 'Indica el origen y el destino y pulsa «Buscar ruta».'
        : 'Indica tu ubicación para ver las gasolineras cercanas.';
      cheapBox.appendChild(el('p', 'empty', msg));
      nearBox.appendChild(el('p', 'empty', msg));
      return;
    }

    if (route) {
      if (!state.cheap.length) {
        var none = 'No hay gasolineras con ' + fuel + ' a menos de ' + state.corridor +
          ' km de la ruta. Aumenta la distancia máxima.';
        cheapBox.appendChild(el('p', 'empty', none));
        nearBox.appendChild(el('p', 'empty', none));
        return;
      }
      pagedList(cheapBox, state.cheap, 'cheap', 'cheapShown');
      pagedList(nearBox, state.near, 'near', 'nearShown');
      return;
    }

    if (!state.cheap.length) {
      cheapBox.appendChild(el('p', 'empty',
        'No hay gasolineras con ' + fuel + ' en ' + state.radius + ' km. Aumenta el radio o mira las más cercanas.'));
    } else {
      pagedList(cheapBox, state.cheap, 'cheap', 'cheapShown');
    }

    var ol2 = el('ol');
    state.near.forEach(function (i) { ol2.appendChild(card(i, false, 'near')); });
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
    $('route-start').hidden = !(!cheap && state.mode === 'route' && state.route);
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
    var r = state.route;
    if (inCorridorData(i)) {
      // The whole trip with the station as a stop: A -> station -> B.
      var la = r.a.lat.toFixed(5) + ',' + r.a.lon.toFixed(5), lb = r.b.lat.toFixed(5) + ',' + r.b.lon.toFixed(5);
      var first = function (t) { return t.split(',')[0]; };
      box.appendChild(navLink('Google Maps: ' + first(r.a.label) + ' → parada → ' + first(r.b.label),
        'https://www.google.com/maps/dir/?api=1&origin=' + la + '&destination=' + lb + '&waypoints=' + ll +
        '&travelmode=driving', true));
      box.appendChild(navLink('Google Maps: solo hasta la gasolinera', 'https://www.google.com/maps/dir/?api=1&destination=' + ll));
    } else {
      box.appendChild(navLink('Google Maps', 'https://www.google.com/maps/dir/?api=1&destination=' + ll, true));
    }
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

  // ------------------------------------------------------------------ route mode
  // A -> B: the road route comes from the public OSRM server run by FOSSGIS
  // (usage policy: max 1 request/second, no heavy use, attribution + "fix the
  // map" link). If it fails or refuses, a straight line A -> B is used instead
  // and the page says so. Only A and B are sent; filtering happens here.
  var ROUTE_URL = 'https://routing.openstreetmap.de/routed-car/route/v1/driving/';
  var ROUTE_ATTR = 'Ruta: <a href="https://routing.openstreetmap.de/about.html">FOSSGIS / OSRM</a> · ' +
    '<a href="https://www.openstreetmap.org/fixthemap">Mejorar el mapa</a>';   // constant text, no data
  var ends = { a: null, b: null };             // chosen endpoints {lat, lon, label}
  var routeLayers = null;                      // {corridor, line, a, b, lat0}
  var routeAttr = false;
  var lastRoute = 0, routeCache = new Map();

  function fetchRoute(a, b) {
    var key = [a.lat, a.lon, b.lat, b.lon].map(function (v) { return v.toFixed(5); }).join(',');
    if (routeCache.has(key)) return Promise.resolve(routeCache.get(key));
    var wait = Math.max(0, lastRoute + 1100 - Date.now()); // policy: max 1 request/second
    lastRoute = Date.now() + wait;
    var timer = null;
    return new Promise(function (r) { setTimeout(r, wait); }).then(function () {
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctl) timer = setTimeout(function () { ctl.abort(); }, 20000);
      var url = ROUTE_URL + a.lon.toFixed(5) + ',' + a.lat.toFixed(5) + ';' + b.lon.toFixed(5) + ',' + b.lat.toFixed(5) +
        '?overview=full&geometries=geojson&alternatives=false&steps=false';
      return fetch(url, { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined });
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var rt = j && j.code === 'Ok' && Array.isArray(j.routes) ? j.routes[0] : null;
      var c = rt && rt.geometry && rt.geometry.coordinates;
      if (!Array.isArray(c) || c.length < 2) throw new Error(j && j.code ? String(j.code) : 'sin ruta');
      var coords = [];
      for (var i = 0; i < c.length; i++) {
        var lon = Number(c[i] && c[i][0]), lat = Number(c[i] && c[i][1]);
        if (isFinite(lat) && isFinite(lon)) coords.push([lat, lon]);
      }
      if (coords.length < 2) throw new Error('geometría vacía');
      var res = { coords: coords, km: Number(rt.distance) / 1000, min: Number(rt.duration) / 60, straight: false };
      routeCache.set(key, res);
      return res;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function straightRoute(a, b) {
    return { coords: [[a.lat, a.lon], [b.lat, b.lon]], km: haversine(a.lat, a.lon, b.lat, b.lon), min: null, straight: true };
  }

  // For every station: km along the route to its nearest point (along) and the
  // straight-line distance to the route (off; Infinity beyond MAX_CORRIDOR).
  // Segments are split into pieces no longer than MAX_CORRIDOR and indexed in a
  // grid of MAX_CORRIDOR-sized cells, so each station only checks nearby pieces.
  function analyseRoute(coords) {
    var rad = Math.PI / 180, n = coords.length, G = MAX_CORRIDOR;
    var lat0 = 0, minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    coords.forEach(function (c) {
      lat0 += c[0];
      if (c[0] < minLat) minLat = c[0]; if (c[0] > maxLat) maxLat = c[0];
      if (c[1] < minLon) minLon = c[1]; if (c[1] > maxLon) maxLon = c[1];
    });
    lat0 /= n;
    var kx = 111.32 * Math.cos(lat0 * rad), ky = 110.574;     // km per degree near the route
    var cum = new Float64Array(n);
    for (var i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);

    var grid = new Map();
    function cellKey(cx, cy) { return cx + ':' + cy; }
    for (var s = 0; s < n - 1; s++) {
      var x1 = coords[s][1] * kx, y1 = coords[s][0] * ky, x2 = coords[s + 1][1] * kx, y2 = coords[s + 1][0] * ky;
      var parts = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / G));
      for (var k = 0; k < parts; k++) {
        var t0 = k / parts, t1 = (k + 1) / parts;
        var p = { s: s, t0: t0, t1: t1,
          x1: x1 + (x2 - x1) * t0, y1: y1 + (y2 - y1) * t0, x2: x1 + (x2 - x1) * t1, y2: y1 + (y2 - y1) * t1 };
        var cx0 = Math.floor((Math.min(p.x1, p.x2) - G) / G), cx1 = Math.floor((Math.max(p.x1, p.x2) + G) / G);
        var cy0 = Math.floor((Math.min(p.y1, p.y2) - G) / G), cy1 = Math.floor((Math.max(p.y1, p.y2) + G) / G);
        for (var cx = cx0; cx <= cx1; cx++) {
          for (var cy = cy0; cy <= cy1; cy++) {
            var key = cellKey(cx, cy), list = grid.get(key);
            if (list) list.push(p); else grid.set(key, [p]);
          }
        }
      }
    }

    var st = state.stations, along = new Float32Array(st.length), off = new Float32Array(st.length).fill(Infinity);
    var dLat = G / ky * 1.2, dLon = G / (111.32 * Math.cos(Math.max(Math.abs(minLat), Math.abs(maxLat)) * rad)) * 1.2;
    for (var j = 0; j < st.length; j++) {
      var sl = st[j].lat, so = st[j].lon;
      if (sl < minLat - dLat || sl > maxLat + dLat || so < minLon - dLon || so > maxLon + dLon) continue;
      var x = so * kx, y = sl * ky;
      var cand = grid.get(cellKey(Math.floor(x / G), Math.floor(y / G)));
      if (!cand) continue;
      var best = Infinity, bp = null, bt = 0;
      for (var q = 0; q < cand.length; q++) {
        var pc = cand[q], dx = pc.x2 - pc.x1, dy = pc.y2 - pc.y1, l2 = dx * dx + dy * dy;
        var t = l2 ? Math.max(0, Math.min(1, ((x - pc.x1) * dx + (y - pc.y1) * dy) / l2)) : 0;
        var ex = pc.x1 + dx * t - x, ey = pc.y1 + dy * t - y, d2 = ex * ex + ey * ey;
        if (d2 < best) { best = d2; bp = pc; bt = t; }
      }
      if (!bp || best > G * G * 1.3) continue;
      // Exact distance to the nearest route point (the flat projection is only used to find it).
      var T = bp.t0 + (bp.t1 - bp.t0) * bt, A = coords[bp.s], B = coords[bp.s + 1];
      var d = haversine(sl, so, A[0] + (B[0] - A[0]) * T, A[1] + (B[1] - A[1]) * T);
      if (d > G) continue;
      off[j] = d;
      along[j] = cum[bp.s] + (cum[bp.s + 1] - cum[bp.s]) * T;
    }
    return { along: along, off: off, lat0: lat0 };
  }

  // The corridor is drawn as a translucent line whose stroke is as wide as the
  // corridor (2 x distance) at the current zoom, so its edges are "distance km
  // from the route" (within a few % across Spain's latitudes).
  function corridorWeight() {
    var mpp = 156543.03392 * Math.cos(routeLayers.lat0 * Math.PI / 180) / Math.pow(2, map.getZoom());
    return Math.max(2, 2 * state.corridor * 1000 / mpp);
  }
  function refreshCorridor() {
    if (routeLayers) routeLayers.corridor.setStyle({ weight: corridorWeight() });
  }
  map.on('zoomend', refreshCorridor);

  function pinIcon(letter) {
    return L.divIcon({ html: el('span', null, letter), className: 'route-pin', iconSize: [26, 26] });
  }

  function clearRouteLayers() {
    if (!routeLayers) return;
    ['corridor', 'line', 'a', 'b'].forEach(function (k) { routeLayers[k].remove(); });
    routeLayers = null;
  }

  function showRouteLayers(on) {
    if (routeLayers) {
      ['corridor', 'line', 'a', 'b'].forEach(function (k) {
        if (on) routeLayers[k].addTo(map); else routeLayers[k].remove();
      });
    }
    var wantAttr = on && !!state.route && !state.route.straight;
    if (wantAttr !== routeAttr) {
      if (wantAttr) map.attributionControl.addAttribution(ROUTE_ATTR);
      else map.attributionControl.removeAttribution(ROUTE_ATTR);
      routeAttr = wantAttr;
    }
  }

  function drawRoute(r) {
    clearRouteLayers();
    routeLayers = { lat0: r.lat0 };
    routeLayers.corridor = L.polyline(r.coords, {
      color: '#1e88e5', opacity: 0.16, weight: 2, lineCap: 'round', lineJoin: 'round', interactive: false, noClip: true
    });
    routeLayers.line = L.polyline(r.coords, {
      color: '#0d47a1', opacity: 0.9, weight: 4, dashArray: r.straight ? '10 8' : null, interactive: false
    });
    routeLayers.a = L.marker(r.coords[0], { icon: pinIcon('A'), interactive: false, keyboard: false, zIndexOffset: 900 });
    routeLayers.b = L.marker(r.coords[r.coords.length - 1], { icon: pinIcon('B'), interactive: false, keyboard: false, zIndexOffset: 900 });
    routeLayers.corridor.setStyle({ weight: corridorWeight() });
    showRouteLayers(state.mode === 'route');
  }

  function fmtDuration(min) {
    var h = Math.floor(min / 60), m = Math.round(min % 60);
    if (m === 60) { h += 1; m = 0; }
    return h ? h + ' h ' + m + ' min' : m + ' min';
  }

  function setRoute(r, a, b, reason) {
    var geo = analyseRoute(r.coords);
    state.route = { coords: r.coords, km: r.km, min: r.min, straight: r.straight, a: a, b: b,
      along: geo.along, off: geo.off, lat0: geo.lat0 };
    state.cheapShown = PAGE_SIZE;
    state.nearShown = PAGE_SIZE;
    drawRoute(state.route);
    var info = $('route-info');
    info.hidden = false;
    info.classList.toggle('warn', r.straight);
    if (r.straight) {
      info.textContent = 'No se pudo obtener la ruta por carretera' + (reason ? ' (' + reason + ')' : '') +
        '. Se usa una línea recta de ' + nfKm0.format(r.km) + ' km: las distancias se miden respecto a esa línea, ' +
        'no a la carretera.';
      setStatus('Ruta aproximada en línea recta.', true);
    } else {
      info.textContent = a.label + ' → ' + b.label + ': ' + nfKm0.format(r.km) + ' km por carretera, unas ' +
        fmtDuration(r.min) + '.';
      setStatus('');
    }
    update(true);
  }

  function shortName(name) { return name.split(',').slice(0, 2).join(',').trim(); }

  function pickEnd(which, p) {
    ends[which] = { lat: p.lat, lon: p.lon, label: shortName(p.name) || p.name };
    $('route-' + which).value = ends[which].label;
    $('route-' + which + '-results').hidden = true;
    return ends[which];
  }

  // Resolve one endpoint from its text box: reuse the chosen place if the text
  // is unchanged, else geocode it (a list is shown when there are several).
  function resolveEnd(which) {
    var q = $('route-' + which).value.trim(), name = which === 'a' ? 'el origen' : 'el destino';
    if (ends[which] && ends[which].label === q) return Promise.resolve(ends[which]);
    ends[which] = null;
    if (q.length < 2) { setStatus('Indica ' + name + '.', true); return Promise.resolve(null); }
    return nominatim(q).then(function (res) {
      var box = $('route-' + which + '-results');
      box.replaceChildren();
      if (!res.length) { box.hidden = true; setStatus('No se encontró "' + q + '".', true); return null; }
      if (res.length === 1) return pickEnd(which, res[0]);
      res.forEach(function (p) {
        var li = el('li'), btn = el('button', null, p.name);
        btn.type = 'button';
        btn.addEventListener('click', function () { pickEnd(which, p); submitRoute(); });
        li.appendChild(btn);
        box.appendChild(li);
      });
      box.hidden = false;
      setStatus('Elige ' + name + ':');
      return null;
    });
  }

  var routeBusy = false;
  function submitRoute() {
    if (!state.stations.length || routeBusy) return;
    routeBusy = true;
    var a;
    resolveEnd('a').then(function (pa) {
      a = pa;
      return a ? resolveEnd('b') : null;
    }).then(function (b) {
      if (!a || !b) return;
      if (haversine(a.lat, a.lon, b.lat, b.lon) < 1) { setStatus('El origen y el destino son el mismo lugar.', true); return; }
      setStatus('Calculando ruta…');
      return fetchRoute(a, b).then(function (r) {
        setRoute(r, a, b);
      }, function (err) {
        setRoute(straightRoute(a, b), a, b, err && err.name === 'AbortError' ? 'sin respuesta' : (err && err.message) || '');
      });
    }).catch(function () {
      setStatus('La búsqueda de localidades no está disponible ahora mismo.', true);
    }).then(function () { routeBusy = false; });
  }

  $('route-form').addEventListener('submit', function (e) { e.preventDefault(); submitRoute(); });
  $('route-a-me').addEventListener('click', function () {
    function useHere(lat, lon) {
      ends.a = { lat: lat, lon: lon, label: 'Mi ubicación' };
      $('route-a').value = 'Mi ubicación';
      $('route-a-results').hidden = true;
      setStatus('Origen: tu ubicación.');
    }
    if (state.pos) { useHere(state.pos.lat, state.pos.lon); return; }
    if (!('geolocation' in navigator)) { setStatus('Tu navegador no permite obtener la ubicación.', true); return; }
    setStatus('Obteniendo ubicación…');
    navigator.geolocation.getCurrentPosition(function (p) {
      useHere(p.coords.latitude, p.coords.longitude);
    }, function () {
      setStatus('No se pudo obtener tu ubicación. Escribe la localidad de salida.', true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });

  // "Elegir en el mapa" for the destination: the next tap on the map sets it,
  // and the route is searched straight away if the origin is filled in.
  var MAP_POINT = 'Punto del mapa';
  function setPickingDest(on) {
    state.pickingDest = on;
    $('route-b-map').setAttribute('aria-pressed', on ? 'true' : 'false');
    $('map').classList.toggle('picking', on || state.picking);
    if (on) {
      setStatus('Toca el mapa para elegir el destino.');
      $('map').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  function pickDestOnMap(lat, lon) {
    ends.b = { lat: lat, lon: lon, label: MAP_POINT };
    $('route-b').value = MAP_POINT;
    $('route-b-results').hidden = true;
    setPickingDest(false);
    if ($('route-a').value.trim()) submitRoute();
    else setStatus('Destino elegido en el mapa. Indica el origen y pulsa «Buscar ruta».');
  }
  $('route-b-map').addEventListener('click', function () { setPickingDest(!state.pickingDest); });

  function setMode(mode, fit) {
    state.mode = mode;
    $('mode-near').hidden = mode !== 'near';
    $('mode-route').hidden = mode !== 'route';
    document.querySelector('input[name="mode"][value="' + mode + '"]').checked = true;
    if (radiusCircle) { if (mode === 'near') radiusCircle.addTo(map); else radiusCircle.remove(); }
    showRouteLayers(mode === 'route');
    setPickingDest(false);
    setPicking(false);
    setStatus('');
    state.cheapShown = PAGE_SIZE;
    state.nearShown = PAGE_SIZE;
    update(fit);
  }
  document.querySelectorAll('input[name="mode"]').forEach(function (r) {
    r.addEventListener('change', function () { setMode(r.value, true); savePrefs(); });
  });
  $('corridor').addEventListener('input', function () {
    state.corridor = parseInt(this.value, 10);
    $('corridor-val').textContent = state.corridor + ' km';
    state.cheapShown = PAGE_SIZE;
    state.nearShown = PAGE_SIZE;
    refreshCorridor();
    update(false);
  });
  $('corridor').addEventListener('change', savePrefs);
  document.querySelectorAll('input[name="rstart"]').forEach(function (r) {
    r.addEventListener('change', function () {
      state.routeStart = r.value;
      state.nearShown = PAGE_SIZE;
      savePrefs();
      update(false);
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
    $('corridor').value = state.corridor;
    $('corridor-val').textContent = state.corridor + ' km';
    document.querySelector('input[name="rstart"][value="' + state.routeStart + '"]').checked = true;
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

  // ------------------------------------------------------------------ price update in the browser
  // When the published prices are old (the scheduled job can't always reach the
  // Ministry), the visitor can download them straight from the Ministry: its
  // server allows cross-origin requests. Only on a button press: it's ~12 MB
  // and it sends the visitor's IP address (never the location) to the Ministry.
  // The compact result is kept in IndexedDB, so it's reused on later visits
  // until even that copy is old.
  //
  // transformRaw() mirrors transform() in scripts/fetch_stations.py: keep the
  // field names, limits and checks of both in step.
  var MINISTRY_URL = 'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/';
  var MINISTRY_TIMEOUT_MS = 120000;
  var MAX_DOWNLOAD = 40 * 1024 * 1024;   // refuse absurdly large responses
  var MIN_STATIONS = 10000, MAX_BAD_ROW_RATIO = 0.05;
  var LAT_RANGE = [27.0, 44.5], LON_RANGE = [-18.5, 4.6], PRICE_RANGE = [0.3, 5.0];
  var F = {
    id: 'IDEESS', brand: 'Rótulo', address: 'Dirección', locality: 'Localidad',
    municipality: 'Municipio', province: 'Provincia', hours: 'Horario', lat: 'Latitud',
    lon: 'Longitud (WGS84)', g95: 'Precio Gasolina 95 E5', lpg: 'Precio Gases licuados del petróleo'
  };

  function DataError(msg) { this.message = msg; }

  function parseNum(v) {
    var s = v == null ? '' : String(v).trim();
    if (!s) return null;
    var n = Number(s.replace(',', '.'));
    if (!isFinite(n)) throw new DataError('número no válido');
    return n;
  }
  function inRange(v, r) { return v >= r[0] && v <= r[1]; }
  function cleanText(v) { return (v == null ? '' : String(v)).split(/\s+/).filter(Boolean).join(' '); }

  // '22/12/2026 17:10:31' (Madrid local time) -> ISO 8601 with the CET/CEST
  // offset (EU rule: summer time from the last Sunday of March 02:00 to the
  // last Sunday of October 03:00), same as madrid_offset_hours() in Python.
  function lastSunday(y, m) {   // m: 1-12
    var d = new Date(Date.UTC(y, m, 0));
    return d.getUTCDate() - d.getUTCDay();
  }
  function parseFecha(s) {
    var m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(String(s || '').trim());
    if (!m) throw new DataError('fecha no válida');
    var y = +m[3], mo = +m[2], d = +m[1], h = +m[4];
    var local = Date.UTC(y, mo - 1, d, h, +m[5], +m[6]);
    var start = Date.UTC(y, 2, lastSunday(y, 3), 2), end = Date.UTC(y, 9, lastSunday(y, 10), 3);
    var off = local >= start && local < end ? 2 : 1;
    var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return m[3] + '-' + m[2] + '-' + m[1] + 'T' + p2(h) + ':' + m[5] + ':' + m[6] + '+0' + off + ':00';
  }

  function transformRaw(data) {
    if (!data || typeof data !== 'object') throw new DataError('respuesta no válida');
    if (data.ResultadoConsulta !== 'OK') throw new DataError('el Ministerio respondió ' + String(data.ResultadoConsulta));
    var updated = parseFecha(data.Fecha);
    var rows = data.ListaEESSPrecio;
    if (!Array.isArray(rows)) throw new DataError('faltan las gasolineras');
    if (rows.length < MIN_STATIONS) throw new DataError('solo ' + rows.length + ' gasolineras');
    // Guard against renamed fields: these must exist on (nearly) every row.
    // (The station ID is optional, as in Python: the spreadsheet source has none.)
    ['brand', 'address', 'province', 'hours', 'lat', 'lon', 'g95', 'lpg'].forEach(function (k) {
      var missing = 0;
      for (var i = 0; i < rows.length; i++) if (!rows[i] || !(F[k] in rows[i])) missing++;
      if (missing > rows.length * MAX_BAD_ROW_RATIO) throw new DataError('falta el campo ' + F[k]);
    });

    var out = [], bad = 0, seen = new Set(), g95n = 0, lpgn = 0;
    rows.forEach(function (r) {
      var sid, lat, lon, g95, lpg;
      try {
        sid = r[F.id] == null ? '' : String(r[F.id]).trim();
        lat = parseNum(r[F.lat]); lon = parseNum(r[F.lon]);
        g95 = parseNum(r[F.g95]); lpg = parseNum(r[F.lpg]);
      } catch (e) { bad++; return; }
      if (sid && seen.has(sid)) { bad++; return; }   // a repeated station ID
      if (lat == null || lon == null || !inRange(lat, LAT_RANGE) || !inRange(lon, LON_RANGE)) return;
      if (g95 != null && !inRange(g95, PRICE_RANGE)) g95 = null;
      if (lpg != null && !inRange(lpg, PRICE_RANGE)) lpg = null;
      if (g95 == null && lpg == null) return;
      if (sid) seen.add(sid);
      if (g95 != null) g95n++;
      if (lpg != null) lpgn++;
      out.push({
        b: cleanText(r[F.brand]),
        a: cleanText(r[F.address]).replace(/[ ,]+$/, ''),
        t: cleanText(r[F.locality]) || cleanText(r[F.municipality]),
        p: cleanText(r[F.province]),
        h: cleanText(r[F.hours]),
        lat: Number(lat.toFixed(5)),    // rounds the exact value, like Python's round()
        lon: Number(lon.toFixed(5)),
        g95: g95,
        lpg: lpg
      });
    });
    if (bad > rows.length * MAX_BAD_ROW_RATIO) throw new DataError(bad + ' filas no válidas');
    if (out.length < MIN_STATIONS) throw new DataError('solo ' + out.length + ' gasolineras válidas');
    if (g95n < MIN_STATIONS * 0.8) throw new DataError('muy pocos precios de Gasolina 95');
    if (lpgn < 300) throw new DataError('muy pocos precios de GLP');
    // Same order as Python: province, town, address, lat, lon.
    var cmp = function (x, y) { return x < y ? -1 : x > y ? 1 : 0; };
    out.sort(function (a, b) {
      return cmp(a.p, b.p) || cmp(a.t, b.t) || cmp(a.a, b.a) || a.lat - b.lat || a.lon - b.lon;
    });
    return { updated: updated, count: out.length, s: out };
  }

  // Basic shape check for data from stations.json or the saved copy.
  function usable(d) {
    return d && Array.isArray(d.s) && d.s.length >= MIN_STATIONS && !isNaN(new Date(d.updated));
  }

  // --- saved copy (IndexedDB). Every failure (private mode, quota…) just means "no copy".
  var DB_NAME = 'cff', DB_STORE = 'kv', DB_KEY = 'stations';
  function idb(mode, fn) {
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) { reject(new Error('sin IndexedDB')); return; }
      var open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = function () { open.result.createObjectStore(DB_STORE); };
      open.onerror = function () { reject(open.error); };
      open.onsuccess = function () {
        var db = open.result, tx = db.transaction(DB_STORE, mode), req = fn(tx.objectStore(DB_STORE));
        tx.oncomplete = function () { db.close(); resolve(req && req.result); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error); };
      };
    });
  }
  function loadSaved() {
    return idb('readonly', function (s) { return s.get(DB_KEY); }).catch(function () { return null; });
  }
  function saveCopy(data) {
    return idb('readwrite', function (s) { return s.put(data, DB_KEY); }).catch(function () { return null; });
  }

  // Download with progress (bytes received / Content-Length when known).
  function downloadMinistry(onProgress) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, MINISTRY_TIMEOUT_MS) : null;
    return fetch(MINISTRY_URL, {
      headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      if (!r.ok) throw new DataError('el Ministerio respondió HTTP ' + r.status);
      var total = Number(r.headers.get('Content-Length')) || 0;
      if (total > MAX_DOWNLOAD) throw new DataError('respuesta demasiado grande');
      if (!r.body || !r.body.getReader) return r.text();
      var reader = r.body.getReader(), chunks = [], got = 0;
      function pump() {
        return reader.read().then(function (res) {
          if (res.done) return;
          got += res.value.length;
          if (got > MAX_DOWNLOAD) { reader.cancel(); throw new DataError('respuesta demasiado grande'); }
          chunks.push(res.value);
          onProgress(got, total);
          return pump();
        });
      }
      return pump().then(function () {
        var all = new Uint8Array(got), pos = 0;
        chunks.forEach(function (c) { all.set(c, pos); pos += c.length; });
        return new TextDecoder('utf-8').decode(all);   // drops a leading BOM
      });
    }).then(function (text) {
      if (timer) clearTimeout(timer);
      return JSON.parse(text);
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  var updating = false;
  function updateFromMinistry() {
    if (updating) return;
    updating = true;
    var btn = $('btn-update'), bar = $('update-progress'), msg = $('update-msg');
    btn.disabled = true;
    bar.hidden = false;
    bar.removeAttribute('value');          // indeterminate until the size is known
    msg.textContent = 'Descargando del Ministerio…';
    downloadMinistry(function (got, total) {
      if (total) { bar.max = total; bar.value = got; }
      msg.textContent = 'Descargando del Ministerio… ' + nfKm1.format(got / 1048576) + ' MB' +
        (total ? ' de ' + nfKm1.format(total / 1048576) : '');
    }).then(function (raw) {
      msg.textContent = 'Procesando…';
      var data = transformRaw(raw);
      return saveCopy(data).then(function () {
        applyData(data);
        msg.textContent = 'Precios actualizados desde el Ministerio.';
      });
    }).catch(function (err) {
      var why = err instanceof DataError ? err.message
        : err && err.name === 'AbortError' ? 'el servidor no respondió a tiempo'
        : err instanceof SyntaxError ? 'respuesta no válida'
        : 'no se pudo conectar con el Ministerio';
      msg.textContent = 'No se pudieron actualizar los precios (' + why + '). Se mantienen los anteriores.';
    }).then(function () {
      updating = false;
      btn.disabled = false;
      bar.hidden = true;
    });
  }
  $('btn-update').addEventListener('click', updateFromMinistry);

  function showUpdated(iso) {
    var u = $('updated'), t = new Date(iso);
    var stale = isNaN(t) || Date.now() - t.getTime() > STALE_MS;
    if (isNaN(t)) u.textContent = 'Fecha de precios desconocida';
    else {
      var txt = new Intl.DateTimeFormat('es-ES', {
        dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid'
      }).format(t);
      u.textContent = 'Precios actualizados: ' + txt + (stale ? ' (pueden no estar al día)' : '');
    }
    u.classList.toggle('stale', stale);
    u.classList.remove('error');
    // The update box stays visible after an update so its result message can be read.
    if (stale) $('refresh').hidden = false;
    else if (!updating && !$('update-msg').textContent) $('refresh').hidden = true;
    $('btn-update').hidden = !stale;
  }

  // Use a (new) data set: rebuild the markers and recompute distances, route
  // matching and lists, keeping the current position, route and settings.
  function applyData(data) {
    var first = !state.stations.length;   // nothing loaded before (stations.json failed)
    map.closePopup();
    state.stations = data.s;
    priceLayer.clearLayers();
    cluster.clearLayers();
    buildMarkers();
    if (state.pos) {
      var st = state.stations, d = new Float64Array(st.length);
      for (var i = 0; i < st.length; i++) d[i] = haversine(state.pos.lat, state.pos.lon, st[i].lat, st[i].lon);
      state.dist = d;
    }
    if (state.route) {
      var geo = analyseRoute(state.route.coords);
      state.route.along = geo.along;
      state.route.off = geo.off;
    }
    state.cheapShown = PAGE_SIZE;
    state.nearShown = PAGE_SIZE;
    showUpdated(data.updated);
    update(false);
    if (first) locate();
  }

  // ------------------------------------------------------------------ boot
  loadPrefs();
  syncControls();
  setMode(state.mode, false);

  // Privacy text: collapsed on desktop, always open on smaller screens
  // (900px matches the desktop layout in style.css).
  var wide = window.matchMedia('(min-width: 900px)');
  function syncPrivacy() { $('privacy').open = !wide.matches; }
  syncPrivacy();
  wide.addEventListener('change', syncPrivacy);

  // Use whichever is newer: the published stations.json or the copy saved on
  // this device by an earlier "Actualizar precios".
  var published = fetch(DATA_URL, { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(function (d) { return usable(d) ? d : null; }, function () { return null; });
  Promise.all([published, loadSaved()]).then(function (res) {
    var pub = res[0], saved = usable(res[1]) ? res[1] : null;
    var data = pub && saved ? (new Date(saved.updated) > new Date(pub.updated) ? saved : pub) : pub || saved;
    if (!data) {
      var u = $('updated');
      u.textContent = 'No se pudieron cargar los precios.';
      u.classList.add('error');
      $('refresh').hidden = false;
      $('btn-update').hidden = false;
      return;
    }
    state.stations = data.s;
    showUpdated(data.updated);
    buildMarkers();
    update(false);
    locate();
  });
})();
