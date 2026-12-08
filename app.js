// SmartOLT FTTH Map
'use strict';

const STORAGE_NODES = 'smartolt_nodes';
const STORAGE_LINKS = 'smartolt_links';
const NODE_TYPES = ['OLT', 'ODC', 'ODP', 'CLOSURE', 'POLE'];

let nodes = loadStoredArray(STORAGE_NODES);
let links = loadStoredArray(STORAGE_LINKS);
let currentMode = 'select';
let cableStartNodeId = null;
let cableDraftPath = [];
let editingCablePath = false;
let selectedNodeId = null;
let selectedLinkIdx = null;
let supabaseClient = null;
let sharedStateReady = false;
let lastSharedUpdatedAt = null;
let sharedSaveQueue = Promise.resolve();
let sharedSavePending = 0;
let lastSharedRefresh = 0;

function loadStoredArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.warn(`Data tersimpan "${key}" rusak dan akan diabaikan.`, error);
    return [];
  }
}

function saveState(shouldFocus = true) {
  try {
    localStorage.setItem(STORAGE_NODES, JSON.stringify(nodes));
    localStorage.setItem(STORAGE_LINKS, JSON.stringify(links));
  } catch (error) {
    console.error('Gagal menyimpan data ke browser.', error);
    alert('Data gagal disimpan oleh browser. Gunakan fitur Backup untuk menyimpan salinan.');
  }
  if (sharedStateReady) queueSharedStateSave();
  renderMap();
  if (shouldFocus) focusMapOnNodes(nodes);
}

function setSyncStatus(message, isError = false) {
  const status = document.getElementById('sync-status');
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function setAuthMessage(message, type = 'error') {
  const status = document.getElementById('auth-message');
  status.textContent = message;
  status.className = `auth-message ${type}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const initialCenter = nodes.length > 0 ? [nodes[0].lat, nodes[0].lon] : [-6.602413, 106.802773];

if (typeof L === 'undefined') {
  document.body.innerHTML = '<p style="padding:24px;font-family:sans-serif">Leaflet gagal dimuat. Periksa koneksi internet lalu muat ulang halaman.</p>';
  throw new Error('Leaflet belum tersedia');
}

const map = L.map('map', {
  zoomControl: false,
  preferCanvas: true
}).setView(initialCenter, 18);

L.control.zoom({ position: 'bottomleft' }).addTo(map);

const googleHybrid = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
  maxZoom: 22,
  maxNativeZoom: 20,
  subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
  detectRetina: true,
  attribution: 'Google Hybrid'
}).addTo(map);

const googleStreets = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', {
  maxZoom: 22,
  maxNativeZoom: 20,
  subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
  detectRetina: true,
  attribution: 'Google Maps'
});

const googleSatellite = L.tileLayer('https://{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', {
  maxZoom: 22,
  maxNativeZoom: 20,
  subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
  detectRetina: true,
  attribution: 'Google Satellite'
});

L.control.layers({
  'Google Satelit + Jalan': googleHybrid,
  'Google Maps': googleStreets,
  'Google Satelit Murni': googleSatellite
}, null, { position: 'bottomleft' }).addTo(map);

const cablesLayer = L.layerGroup().addTo(map);
const markersLayer = L.layerGroup().addTo(map);
const measureLayer = L.layerGroup().addTo(map);
const cableDraftLayer = L.layerGroup().addTo(map);
const cableEditLayer = L.layerGroup().addTo(map);
const cableLines = new Map();
let measurePoints = [];
let measurementLine = null;

function calcDistance(lat1, lon1, lat2, lon2) {
  const earthRadius = 6371000;
  const rad = (degrees) => degrees * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(a));
}

function normalizeCablePath(path) {
  if (!Array.isArray(path)) return null;
  const points = path.map((point) => {
    const lat = Number(Array.isArray(point) ? point[0] : point?.lat);
    const lon = Number(Array.isArray(point) ? point[1] : point?.lon ?? point?.lng);
    return Number.isFinite(lat) && lat >= -90 && lat <= 90
      && Number.isFinite(lon) && lon >= -180 && lon <= 180
      ? { lat, lon }
      : null;
  });
  return points.length >= 2 && points.every(Boolean) ? points : null;
}

function getCablePath(link, source, target) {
  const savedPath = normalizeCablePath(link.path);
  const intermediatePoints = savedPath ? savedPath.slice(1, -1) : [];
  return [
    L.latLng(Number(source.lat), Number(source.lon)),
    ...intermediatePoints.map((point) => L.latLng(point.lat, point.lon)),
    L.latLng(Number(target.lat), Number(target.lon))
  ];
}

function getPathDistance(path) {
  return path.slice(1).reduce((total, point, index) => {
    const previous = path[index];
    return total + calcDistance(previous.lat, previous.lng, point.lat, point.lng);
  }, 0);
}

function serializeCablePath(path) {
  return path.map((point) => ({
    lat: Number(point.lat.toFixed(6)),
    lon: Number(point.lng.toFixed(6))
  }));
}

function renderCableDraft() {
  cableDraftLayer.clearLayers();
  if (!cableStartNodeId || cableDraftPath.length === 0) return;

  if (cableDraftPath.length > 1) {
    L.polyline(cableDraftPath, {
      color: '#f8fafc',
      weight: 4,
      dashArray: '6, 6'
    }).addTo(cableDraftLayer);
  }

  cableDraftPath.slice(1).forEach((point, index) => {
    L.circleMarker(point, {
      radius: 5,
      color: '#0f172a',
      weight: 2,
      fillColor: '#facc15',
      fillOpacity: 1
    }).bindTooltip(`Titik jalur kabel ${index + 1}`).addTo(cableDraftLayer);
  });
}

function getMeasuredDistance() {
  return measurePoints.slice(1).reduce((total, point, index) => {
    const previous = measurePoints[index];
    return total + calcDistance(previous.lat, previous.lng, point.lat, point.lng);
  }, 0);
}

function renderMeasurement() {
  measureLayer.clearLayers();
  measurementLine = null;
  if (measurePoints.length > 1) {
    measurementLine = L.polyline(measurePoints, {
      color: '#facc15',
      weight: 4,
      dashArray: '8, 6'
    }).addTo(measureLayer);
  }

  measurePoints.forEach((point, index) => {
    const handle = L.marker(point, {
      draggable: true,
      icon: L.divIcon({
        className: 'measure-point-handle',
        html: '',
        iconSize: [16, 16],
        iconAnchor: [8, 8]
      })
    }).bindTooltip(`Titik ukur ${index + 1} - tarik untuk menyesuaikan`);

    handle.on('drag', (event) => {
      measurePoints[index] = event.target.getLatLng();
      if (measurementLine) measurementLine.setLatLngs(measurePoints);
      updateMeasurementDisplay();
    });
    handle.on('dragend', renderMeasurement);
    handle.addTo(measureLayer);
  });

  updateMeasurementDisplay();
}

function updateMeasurementDisplay() {
  const distance = getMeasuredDistance();
  document.getElementById('distance-measure-value').textContent =
    `${distance.toLocaleString('id-ID', { maximumFractionDigits: 1 })} m · `
    + `${(distance / 1000).toLocaleString('id-ID', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} km`;
  document.getElementById('btn-undo-measure').disabled = measurePoints.length === 0;
}

function addMeasurementPoint(latlng) {
  measurePoints.push(L.latLng(latlng.lat, latlng.lng));
  renderMeasurement();
}

function openStreetView(latlng) {
  const coordinates = `${latlng.lat},${latlng.lng}`;
  const url = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${encodeURIComponent(coordinates)}`;
  window.open(url, '_blank', 'noopener,noreferrer');
}

function generateNextId(type) {
  let number = 1;
  while (nodes.some((node) => node.id === `${type}-${String(number).padStart(2, '0')}`)) {
    number++;
  }
  return `${type}-${String(number).padStart(2, '0')}`;
}

function getCutImpactedNodes() {
  const impacted = new Set();
  links.forEach((link) => {
    if (link.status === 'CUT') impacted.add(link.target);
  });

  let added = true;
  while (added) {
    added = false;
    links.forEach((link) => {
      if (impacted.has(link.source) && !impacted.has(link.target)) {
        impacted.add(link.target);
        added = true;
      }
    });
  }
  return impacted;
}

function buildSmartIcon(node, isImpacted) {
  if (node.type === 'POLE') {
    return L.divIcon({
      className: 'pole-marker',
      html: '<div style="width:13px;height:13px;background:#facc15;border:2px solid #0f172a;border-radius:50%;box-shadow:0 0 6px #000"></div>',
      iconSize: [13, 13],
      iconAnchor: [6, 6]
    });
  }

  const isFull = node.type === 'ODP' && Number(node.total) > 0
    && Number(node.used) >= Number(node.total);
  const isAlert = node.status === 'LOS' || isImpacted || isFull;

  let background = '#10b981';
  if (node.type === 'OLT') background = '#8b5cf6';
  else if (node.type === 'ODC') background = '#f59e0b';
  else if (node.type === 'CLOSURE') background = '#0ea5e9';
  if (isAlert) background = '#ef4444';
  else if (node.status === 'POWER') background = '#f97316';

  const portTag = Number(node.total) > 0
    ? ` <span style="opacity:.9;font-weight:400">(${Number(node.used) || 0}/${Number(node.total)})</span>`
    : '';

  return L.divIcon({
    className: 'smart-pin-wrapper',
    html: `<div class="smart-pin ${isAlert ? 'pin-alert' : ''}" style="--pin-color:${background}"><span class="smart-pin-id">${escapeHtml(node.id)}${portTag}</span>${node.name ? `<small class="smart-pin-location">${escapeHtml(node.name)}</small>` : ''}</div>`,
    iconSize: null,
    iconAnchor: [0, 0]
  });
}

function renderMap() {
  cablesLayer.clearLayers();
  markersLayer.clearLayers();
  cableDraftLayer.clearLayers();
  cableEditLayer.clearLayers();
  cableLines.clear();

  const search = (document.getElementById('global-search').value || '').trim().toLowerCase();
  const impactedNodes = getCutImpactedNodes();
  const nodeMap = Object.fromEntries(nodes.map((node) => [node.id, node]));

  let totalMeters = 0;
  const cablePalette = { Feeder: '#ef4444', Distribusi: '#38bdf8', Dropcore: '#10b981' };

  links.forEach((link, index) => {
    const source = nodeMap[link.source];
    const target = nodeMap[link.target];
    if (!source || !target) return;

    const path = getCablePath(link, source, target);
    const distance = getPathDistance(path);
    if (Number.isFinite(distance)) totalMeters += distance;

    const isCut = link.status === 'CUT';
    const polyline = L.polyline(path, {
      color: isCut ? '#ef4444' : cablePalette[link.type] || '#94a3b8',
      weight: link.type === 'Feeder' ? 5 : 3.5,
      dashArray: isCut ? '8, 8' : null
    });

    polyline.bindTooltip(
      `${isCut ? 'PUTUS: ' : ''}[${escapeHtml(link.type)}] ${escapeHtml(source.id)} -> ${escapeHtml(target.id)} (${distance.toFixed(1)} m)`
    );
    polyline.on('click', (event) => {
      L.DomEvent.stopPropagation(event);
      openCableInspector(index, distance);
    });
    polyline.addTo(cablesLayer);
    cableLines.set(index, polyline);
  });

  nodes.forEach((node) => {
    if (!Number.isFinite(Number(node.lat)) || !Number.isFinite(Number(node.lon))) return;

    const matchesSearch = !search
      || String(node.id || '').toLowerCase().includes(search)
      || String(node.name || '').toLowerCase().includes(search)
      || String(node.pon || '').toLowerCase().includes(search);
    if (!matchesSearch) return;

    const isImpacted = impactedNodes.has(node.id);
    const marker = L.marker([Number(node.lat), Number(node.lon)], {
      icon: buildSmartIcon(node, isImpacted),
      draggable: currentMode === 'select'
    });

    marker.bindTooltip(
      `<b>${escapeHtml(node.id)}</b> - ${escapeHtml(node.name || '')}${node.pon ? ` | PON ${escapeHtml(node.pon)}` : ''}`
    );

    marker.on('click', (event) => {
      L.DomEvent.stopPropagation(event);
      if (editingCablePath && selectedLinkIdx !== null) addCablePathPoint(event.latlng);
      else if (currentMode === 'CABLE') handleCableClick(node);
      else if (currentMode === 'MEASURE') addMeasurementPoint(event.latlng);
      else if (currentMode === 'STREETVIEW') openStreetView(event.latlng);
      else openNodeInspector(node.id);
    });

    marker.on('dragend', (event) => {
      const position = event.target.getLatLng();
      node.lat = Number(position.lat.toFixed(6));
      node.lon = Number(position.lng.toFixed(6));
      saveState();
      if (selectedNodeId === node.id) openNodeInspector(node.id);
    });

    marker.addTo(markersLayer);
  });

  document.getElementById('cnt-olt').textContent = nodes.filter((node) => node.type === 'OLT').length;
  document.getElementById('cnt-odc').textContent = nodes.filter((node) => node.type === 'ODC').length;

  const odps = nodes.filter((node) => node.type === 'ODP');
  const alertOdps = odps.filter((node) =>
    node.status === 'LOS'
    || impactedNodes.has(node.id)
    || (Number(node.total) > 0 && Number(node.used) >= Number(node.total))
  );
  document.getElementById('cnt-odp-ok').textContent = odps.length - alertOdps.length;
  document.getElementById('cnt-odp-alert').textContent = alertOdps.length;
  document.getElementById('cnt-cable').textContent =
    `${Math.round(totalMeters * 1.1).toLocaleString('id-ID')} m`;

  renderCableDraft();
  if (editingCablePath && selectedLinkIdx !== null) {
    renderCablePathHandles(selectedLinkIdx);
  }
}

function updateCableInspectorDistance(distance) {
  document.getElementById('cable-dist-text').textContent =
    `${distance.toLocaleString('id-ID', { maximumFractionDigits: 1 })} m`;
  document.getElementById('cable-slack-text').textContent =
    `${(distance * 1.1).toLocaleString('id-ID', { maximumFractionDigits: 1 })} m`;
}

function renderCablePathHandles(index) {
  cableEditLayer.clearLayers();
  if (!editingCablePath) return;

  const link = links[index];
  if (!link) return;
  const source = nodes.find((node) => node.id === link.source);
  const target = nodes.find((node) => node.id === link.target);
  if (!source || !target) return;

  const path = getCablePath(link, source, target);
  path.slice(1, -1).forEach((point, pointIndex) => {
    const handle = L.marker(point, {
      draggable: true,
      icon: L.divIcon({
        className: 'measure-point-handle cable-point-handle',
        html: '',
        iconSize: [16, 16],
        iconAnchor: [8, 8]
      })
    }).bindTooltip(`Titik jalur kabel ${pointIndex + 1} - tarik untuk menyesuaikan`);

    handle.on('drag', (event) => {
      path[pointIndex + 1] = event.target.getLatLng();
      link.path = serializeCablePath(path);
      const distance = getPathDistance(path);
      const line = cableLines.get(index);
      if (line) {
        line.setLatLngs(path);
        line.setTooltipContent(
          `${link.status === 'CUT' ? 'PUTUS: ' : ''}[${escapeHtml(link.type)}] `
          + `${escapeHtml(source.id)} -> ${escapeHtml(target.id)} (${distance.toFixed(1)} m)`
        );
      }
      updateCableInspectorDistance(distance);
    });
    handle.on('dragend', () => saveState(false));
    handle.addTo(cableEditLayer);
  });
}

function addCablePathPoint(latlng) {
  const link = links[selectedLinkIdx];
  if (!link) return;
  const source = nodes.find((node) => node.id === link.source);
  const target = nodes.find((node) => node.id === link.target);
  if (!source || !target) return;

  const path = getCablePath(link, source, target);
  const clickPoint = map.latLngToLayerPoint(latlng);
  let closestSegment = 0;
  let closestDistance = Infinity;

  for (let index = 0; index < path.length - 1; index++) {
    const start = map.latLngToLayerPoint(path[index]);
    const end = map.latLngToLayerPoint(path[index + 1]);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    const projection = lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((clickPoint.x - start.x) * dx + (clickPoint.y - start.y) * dy) / lengthSquared));
    const projectedX = start.x + projection * dx;
    const projectedY = start.y + projection * dy;
    const distance = (clickPoint.x - projectedX) ** 2 + (clickPoint.y - projectedY) ** 2;
    if (distance < closestDistance) {
      closestDistance = distance;
      closestSegment = index;
    }
  }

  path.splice(closestSegment + 1, 0, L.latLng(latlng.lat, latlng.lng));
  link.path = serializeCablePath(path);
  updateCableInspectorDistance(getPathDistance(path));
  saveState(false);
}

map.on('click', (event) => {
  if (editingCablePath && selectedLinkIdx !== null) {
    addCablePathPoint(event.latlng);
    return;
  }
  if (currentMode === 'CABLE') {
    if (cableStartNodeId) addCableDraftPoint(event.latlng);
    return;
  }
  if (currentMode === 'MEASURE') {
    addMeasurementPoint(event.latlng);
    return;
  }
  if (currentMode === 'STREETVIEW') {
    openStreetView(event.latlng);
    return;
  }
  if (!NODE_TYPES.includes(currentMode)) return;

  const newNode = {
    id: generateNextId(currentMode),
    name: `${currentMode} Lokasi Baru`,
    type: currentMode,
    lat: Number(event.latlng.lat.toFixed(6)),
    lon: Number(event.latlng.lng.toFixed(6)),
    pon: currentMode === 'ODP' ? '0/1/1' : '',
    splitter: currentMode === 'ODP' ? '1:8' : '-',
    used: 0,
    total: currentMode === 'ODP' ? 8 : currentMode === 'ODC' ? 4 : 0,
    rx: currentMode === 'ODP' ? '-18.50' : '',
    status: 'ONLINE',
    notes: ''
  };
  nodes.push(newNode);
  saveState();
  openNodeInspector(newNode.id);
});

function handleCableClick(node) {
  if (!cableStartNodeId) {
    cableStartNodeId = node.id;
    cableDraftPath = [L.latLng(Number(node.lat), Number(node.lon))];
    document.getElementById('cable-step-hint').textContent =
      `Dari [${node.id}] -> klik titik di jalan, lalu pin tujuan...`;
    renderCableDraft();
    return;
  }

  if (cableStartNodeId === node.id) return;

  const completedPath = [
    ...cableDraftPath,
    L.latLng(Number(node.lat), Number(node.lon))
  ];
  const duplicateIndex = links.findIndex((link) =>
    link.source === cableStartNodeId && link.target === node.id
  );
  if (duplicateIndex >= 0) {
    links[duplicateIndex].path = serializeCablePath(completedPath);
  } else {
    links.push({
      source: cableStartNodeId,
      target: node.id,
      type: document.getElementById('active-cable-type').value,
      status: 'OK',
      path: serializeCablePath(completedPath)
    });
  }

  cableStartNodeId = node.id;
  cableDraftPath = [L.latLng(Number(node.lat), Number(node.lon))];
  document.getElementById('cable-step-hint').textContent =
    `Tersambung! Klik titik jalan atau pin berikutnya, atau klik Batal.`;
  saveState(false);
}

function addCableDraftPoint(latlng) {
  cableDraftPath.push(L.latLng(latlng.lat, latlng.lng));
  document.getElementById('cable-step-hint').textContent =
    `Titik jalur ditambahkan (${cableDraftPath.length - 1}). Klik titik jalan lain atau pin tujuan...`;
  renderCableDraft();
}

document.getElementById('btn-cancel-cable').addEventListener('click', () => {
  cableStartNodeId = null;
  cableDraftPath = [];
  cableDraftLayer.clearLayers();
  document.getElementById('cable-step-hint').textContent =
    'Klik pin awal, titik jalan, lalu pin tujuan...';
});

document.getElementById('btn-undo-measure').addEventListener('click', () => {
  measurePoints.pop();
  renderMeasurement();
});

document.getElementById('btn-clear-measure').addEventListener('click', () => {
  measurePoints = [];
  renderMeasurement();
});

document.querySelectorAll('.tool-btn').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.tool-btn').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    currentMode = button.dataset.mode;
    cableStartNodeId = null;
    cableDraftPath = [];
    editingCablePath = false;
    cableDraftLayer.clearLayers();
    cableEditLayer.clearLayers();
    document.getElementById('cable-path-edit-hint').classList.add('hidden');
    document.getElementById('btn-edit-cable-path').textContent = '✏️ Edit Jalur di Peta';
    document.getElementById('btn-edit-cable-path').setAttribute('aria-pressed', 'false');
    map.getContainer().style.cursor = currentMode === 'MEASURE' || currentMode === 'STREETVIEW'
      ? 'crosshair'
      : '';

    const cableBar = document.getElementById('cable-type-bar');
    const measurePanel = document.getElementById('distance-measure-panel');
    const toast = document.getElementById('mode-toast');

    cableBar.classList.toggle('hidden', currentMode !== 'CABLE');
    measurePanel.classList.toggle('hidden', currentMode !== 'MEASURE');

    if (currentMode === 'CABLE') {
      document.getElementById('cable-step-hint').textContent =
        'Klik pin awal, titik jalan, lalu pin tujuan...';
      toast.innerHTML = 'Mode: <strong>Tarik Kabel</strong> - Klik pin awal, titik-titik jalan, lalu pin tujuan.';
    } else if (currentMode === 'MEASURE') {
      toast.innerHTML = 'Mode: <strong>Ukur Jalan</strong> - Klik beberapa titik mengikuti jalan untuk menghitung jarak.';
    } else if (currentMode === 'STREETVIEW') {
      toast.innerHTML = 'Mode: <strong>Street View</strong> - Klik lokasi di peta untuk membuka Google Street View.';
    } else {
      toast.innerHTML = currentMode === 'select'
        ? 'Mode: <strong>Pilih / Geser Pin</strong> - Klik pin untuk edit, atau drag untuk geser.'
        : `Mode: <strong>Tambah ${escapeHtml(currentMode)}</strong> - Klik langsung di titik peta untuk menaruh pin.`;
    }
    renderMap();
  });
});

function openNodeInspector(id) {
  const node = nodes.find((item) => item.id === id);
  if (!node) return;

  editingCablePath = false;
  cableEditLayer.clearLayers();
  document.getElementById('cable-path-edit-hint').classList.add('hidden');
  document.getElementById('btn-edit-cable-path').textContent = '✏️ Edit Jalur di Peta';
  document.getElementById('btn-edit-cable-path').setAttribute('aria-pressed', 'false');
  map.getContainer().style.cursor = currentMode === 'MEASURE' || currentMode === 'STREETVIEW'
    ? 'crosshair'
    : '';
  selectedNodeId = id;
  selectedLinkIdx = null;
  document.getElementById('inspector-panel').classList.remove('hidden');
  document.getElementById('form-inspector-node').classList.remove('hidden');
  document.getElementById('inspector-cable-body').classList.add('hidden');

  document.getElementById('insp-badge').textContent = node.type;
  document.getElementById('insp-title').textContent = node.name;
  document.getElementById('insp-id').value = node.id;
  document.getElementById('insp-name').value = node.name || '';
  document.getElementById('insp-pon').value = node.pon || '';
  document.getElementById('insp-splitter').value = node.splitter || '-';
  document.getElementById('insp-used').value = Number(node.used) || 0;
  document.getElementById('insp-total').value = Number(node.total) || 0;
  document.getElementById('insp-rx').value = node.rx || '';
  document.getElementById('insp-status').value = node.status || 'ONLINE';
  document.getElementById('insp-lat').value = node.lat;
  document.getElementById('insp-lon').value = node.lon;
  document.getElementById('insp-notes').value = node.notes || '';
}

document.getElementById('form-inspector-node').addEventListener('submit', (event) => {
  event.preventDefault();
  const node = nodes.find((item) => item.id === selectedNodeId);
  if (!node) return;

  const previousId = node.id;
  const newId = document.getElementById('insp-id').value.trim();
  if (!newId) {
    alert('ID perangkat wajib diisi.');
    return;
  }
  if (nodes.some((item) => item !== node && item.id.toLowerCase() === newId.toLowerCase())) {
    alert(`ID "${newId}" sudah digunakan perangkat lain.`);
    return;
  }

  const latitude = parseFloat(document.getElementById('insp-lat').value);
  const longitude = parseFloat(document.getElementById('insp-lon').value);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    alert('Latitude atau longitude tidak valid.');
    return;
  }

  const used = Math.max(0, parseInt(document.getElementById('insp-used').value, 10) || 0);
  const total = Math.max(0, parseInt(document.getElementById('insp-total').value, 10) || 0);
  if (newId !== previousId) {
    node.id = newId;
    links.forEach((link) => {
      if (link.source === previousId) link.source = newId;
      if (link.target === previousId) link.target = newId;
    });
    if (cableStartNodeId === previousId) cableStartNodeId = newId;
    selectedNodeId = newId;
  }
  node.name = document.getElementById('insp-name').value.trim();
  node.pon = document.getElementById('insp-pon').value.trim();
  node.splitter = document.getElementById('insp-splitter').value;
  node.used = used;
  node.total = total;
  node.rx = document.getElementById('insp-rx').value.trim();
  node.status = document.getElementById('insp-status').value;
  node.lat = Number(latitude.toFixed(6));
  node.lon = Number(longitude.toFixed(6));
  node.notes = document.getElementById('insp-notes').value.trim();

  document.getElementById('insp-id').value = node.id;
  document.getElementById('insp-title').textContent = node.name;
  saveState();
});

document.getElementById('btn-delete-node').addEventListener('click', () => {
  if (!selectedNodeId || !confirm(`Hapus ${selectedNodeId} beserta jalur kabelnya?`)) return;
  nodes = nodes.filter((node) => node.id !== selectedNodeId);
  links = links.filter((link) => link.source !== selectedNodeId && link.target !== selectedNodeId);
  closeInspector();
  saveState();
});

function openCableInspector(index, distance) {
  const link = links[index];
  if (!link) return;

  editingCablePath = false;
  cableEditLayer.clearLayers();
  document.getElementById('btn-edit-cable-path').textContent = '✏️ Edit Jalur di Peta';
  document.getElementById('btn-edit-cable-path').setAttribute('aria-pressed', 'false');
  document.getElementById('cable-path-edit-hint').classList.add('hidden');
  map.getContainer().style.cursor = currentMode === 'MEASURE' || currentMode === 'STREETVIEW'
    ? 'crosshair'
    : '';

  selectedLinkIdx = index;
  selectedNodeId = null;
  document.getElementById('inspector-panel').classList.remove('hidden');
  document.getElementById('form-inspector-node').classList.add('hidden');
  document.getElementById('inspector-cable-body').classList.remove('hidden');

  document.getElementById('insp-badge').textContent = 'KABEL';
  document.getElementById('insp-title').textContent = `${link.source} -> ${link.target}`;
  document.getElementById('cable-route-text').textContent = `${link.source} ke ${link.target}`;
  updateCableInspectorDistance(distance);
  document.getElementById('insp-cable-type').value = link.type || 'Distribusi';
  document.getElementById('insp-cable-status').value = link.status || 'OK';
}

document.getElementById('btn-edit-cable-path').addEventListener('click', (event) => {
  if (selectedLinkIdx === null || !links[selectedLinkIdx]) return;
  editingCablePath = !editingCablePath;
  event.currentTarget.textContent = editingCablePath
    ? '✓ Selesai Edit Jalur'
    : '✏️ Edit Jalur di Peta';
  event.currentTarget.setAttribute('aria-pressed', String(editingCablePath));
  document.getElementById('cable-path-edit-hint').classList.toggle('hidden', !editingCablePath);
  map.getContainer().style.cursor = editingCablePath
    || currentMode === 'MEASURE'
    || currentMode === 'STREETVIEW'
    ? 'crosshair'
    : '';
  renderCablePathHandles(selectedLinkIdx);
});

document.getElementById('btn-save-cable').addEventListener('click', () => {
  if (selectedLinkIdx === null || !links[selectedLinkIdx]) return;
  links[selectedLinkIdx].type = document.getElementById('insp-cable-type').value;
  links[selectedLinkIdx].status = document.getElementById('insp-cable-status').value;
  saveState();
});

document.getElementById('btn-delete-cable').addEventListener('click', () => {
  if (selectedLinkIdx === null) return;
  links.splice(selectedLinkIdx, 1);
  closeInspector();
  saveState();
});

function closeInspector() {
  document.getElementById('inspector-panel').classList.add('hidden');
  selectedNodeId = null;
  selectedLinkIdx = null;
  editingCablePath = false;
  cableEditLayer.clearLayers();
  document.getElementById('cable-path-edit-hint').classList.add('hidden');
  document.getElementById('btn-edit-cable-path').textContent = '✏️ Edit Jalur di Peta';
  document.getElementById('btn-edit-cable-path').setAttribute('aria-pressed', 'false');
  map.getContainer().style.cursor = currentMode === 'MEASURE' || currentMode === 'STREETVIEW'
    ? 'crosshair'
    : '';
}

document.getElementById('btn-close-inspector').addEventListener('click', closeInspector);
document.getElementById('global-search').addEventListener('input', renderMap);

function downloadBlob(content, filename, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.getElementById('btn-export-json').addEventListener('click', () => {
  downloadBlob(JSON.stringify({ nodes, links }, null, 2), 'smartolt_ftth_map.json', 'application/json');
});

document.getElementById('btn-export-kml').addEventListener('click', () => {
  const mapById = Object.fromEntries(nodes.map((node) => [node.id, node]));
  let body = '';

  nodes.forEach((node) => {
    body += `<Placemark><name>${escapeXml(`[${node.type}] ${node.id} - ${node.name || ''}`)}</name>`
      + `<description>${escapeXml(node.notes || '')}</description>`
      + `<Point><coordinates>${Number(node.lon)},${Number(node.lat)},0</coordinates></Point></Placemark>`;
  });

  links.forEach((link) => {
    const source = mapById[link.source];
    const target = mapById[link.target];
    if (source && target) {
      body += `<Placemark><name>${escapeXml(`${link.type}: ${source.id}-${target.id}`)}</name>`
        + `<LineString><tessellate>1</tessellate><coordinates>`
        + `${getCablePath(link, source, target).map((point) => `${point.lng},${point.lat},0`).join(' ')}`
        + '</coordinates></LineString></Placemark>';
    }
  });

  const kml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
    + `<name>SmartOLT FTTH Map</name>${body}</Document></kml>`;
  downloadBlob(kml, 'smartolt_ftth_map.kml', 'application/vnd.google-earth.kml+xml');
});

function mergeNodesAndLinks(importedNodes, importedLinks) {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const affectedNodeIds = new Set();
  importedNodes.forEach((node) => {
    if (!node || typeof node !== 'object' || typeof node.id !== 'string') return;
    if (!NODE_TYPES.includes(node.type)) return;
    const lat = Number(node.lat);
    const lon = Number(node.lon);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90
      || !Number.isFinite(lon) || lon < -180 || lon > 180) return;
    nodeById.set(node.id, {
      ...node,
      lat,
      lon,
      used: Math.max(0, Number(node.used) || 0),
      total: Math.max(0, Number(node.total) || 0)
    });
    affectedNodeIds.add(node.id);
  });
  nodes = Array.from(nodeById.values());

  const knownIds = new Set(nodes.map((node) => node.id));
  const linkKeys = new Set(
    links.map((link) => `${link.source}|${link.target}|${link.type}|${link.status || 'OK'}`)
  );
  importedLinks.forEach((link) => {
    if (!link || !knownIds.has(link.source) || !knownIds.has(link.target)) return;
    const status = link.status === 'CUT' ? 'CUT' : 'OK';
    const type = ['Feeder', 'Distribusi', 'Dropcore'].includes(link.type) ? link.type : 'Distribusi';
    const key = `${link.source}|${link.target}|${type}|${status}`;
    if (!linkKeys.has(key)) {
      linkKeys.add(key);
      const path = normalizeCablePath(link.path);
      links.push({
        source: link.source,
        target: link.target,
        type,
        status,
        ...(path ? { path } : {})
      });
    }
    affectedNodeIds.add(link.source);
    affectedNodeIds.add(link.target);
  });
  return nodes.filter((node) => affectedNodeIds.has(node.id));
}

function focusMapOnNodes(targetNodes) {
  const locations = targetNodes
    .filter((node) => Number.isFinite(Number(node.lat)) && Number.isFinite(Number(node.lon)))
    .map((node) => [Number(node.lat), Number(node.lon)]);
  if (!locations.length) return;
  if (locations.length === 1) {
    map.setView(locations[0], 18);
    return;
  }
  map.fitBounds(L.latLngBounds(locations), { padding: [48, 48], maxZoom: 18 });
}

function importKml(text) {
  const documentXml = new DOMParser().parseFromString(text, 'application/xml');
  const elementsByLocalName = (parent, name) =>
    Array.from(parent.getElementsByTagName('*'))
      .filter((element) => element.localName === name || element.nodeName.split(':').pop() === name);
  const firstByLocalName = (parent, name) => elementsByLocalName(parent, name)[0] || null;

  if (elementsByLocalName(documentXml, 'parsererror').length) {
    throw new Error('Format KML tidak valid.');
  }

  const importedNodes = [];
  const importedLinks = [];
  const importedIds = new Set();
  const pointIdByCoordinates = new Map();
  const placemarks = elementsByLocalName(documentXml, 'Placemark');

  placemarks.forEach((placemark) => {
    const point = firstByLocalName(placemark, 'Point');
    const coordinatesElement = point && firstByLocalName(point, 'coordinates');
    if (coordinatesElement && coordinatesElement.textContent.trim()) {
      const coordinate = coordinatesElement.textContent.trim().split(/\s+/)[0];
      const coordinates = coordinate.split(',').map(Number);
      const lon = coordinates[0];
      const lat = coordinates[1];
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

      const name = (firstByLocalName(placemark, 'name')?.textContent || '').trim();
      const match = name.match(/^\[(OLT|ODC|ODP|CLOSURE|POLE)\]\s+([^\s]+)/);
      const type = match?.[1] || 'ODP';
      const candidateId = match?.[2] || (name && !/^untitled(?: placemark)?$/i.test(name) ? name : '');
      let id = candidateId;
      if (!id) {
        let number = 1;
        do {
          id = `${type}-${String(number++).padStart(2, '0')}`;
        } while (nodes.some((node) => node.id === id) || importedIds.has(id));
      }
      let duplicateNumber = 2;
      while (importedIds.has(id)) {
        id = candidateId ? `${candidateId}-${duplicateNumber++}` : generateNextId(type);
      }
      importedIds.add(id);
      pointIdByCoordinates.set(`${lat},${lon}`, id);
      importedNodes.push({
        id,
        name: name.replace(/^\[(?:OLT|ODC|ODP|CLOSURE|POLE)\]\s+[^\s]+\s*-?\s*/, '').trim() || id,
        type,
        lat,
        lon,
        pon: '',
        splitter: '-',
        used: 0,
        total: 0,
        rx: '',
        status: 'ONLINE',
        notes: firstByLocalName(placemark, 'description')?.textContent || ''
      });
    }
  });

  // KML LineString maps to cable links by matching place name suffixes or coordinates.
  placemarks.forEach((placemark) => {
    const line = firstByLocalName(placemark, 'LineString');
    const coordinatesElement = line && firstByLocalName(line, 'coordinates');
    if (!coordinatesElement) return;
    const pairs = coordinatesElement.textContent.trim().split(/\s+/)
      .map((pair) => pair.split(',').map(Number))
      .filter((pair) => pair.length >= 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
    if (pairs.length < 2) return;
    const [sourceLon, sourceLat] = pairs[0];
    const [targetLon, targetLat] = pairs[pairs.length - 1];
    const sourceId = pointIdByCoordinates.get(`${sourceLat},${sourceLon}`);
    const targetId = pointIdByCoordinates.get(`${targetLat},${targetLon}`);
    if (sourceId && targetId) {
      const label = firstByLocalName(placemark, 'name')?.textContent || '';
      const typeMatch = label.match(/^(Feeder|Distribusi|Dropcore)/);
      importedLinks.push({
        source: sourceId,
        target: targetId,
        type: typeMatch?.[1] || 'Distribusi',
        status: 'OK',
        path: pairs.map(([lon, lat]) => ({ lat, lon }))
      });
    }
  });

  if (!importedNodes.length && !importedLinks.length) {
    throw new Error('Tidak ditemukan Placemark dengan Point atau LineString. Pastikan file diekspor sebagai KML berisi mark.');
  }
  return mergeNodesAndLinks(importedNodes, importedLinks);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');

  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ',') {
      row.push(field.trim());
      field = '';
    } else if (character === '\n' || character === '\r') {
      row.push(field.trim());
      field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      if (character === '\r' && input[index + 1] === '\n') index++;
    } else {
      field += character;
    }
  }

  if (quoted) throw new Error('CSV memiliki tanda kutip yang tidak berpasangan.');
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);
  if (rows.length < 2) throw new Error('CSV kosong atau hanya berisi judul kolom.');
  return rows;
}

function normalizeCsvHeader(header) {
  return header.trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function importCsv(text) {
  const [headers, ...records] = parseCsv(text);
  const aliases = {
    id: ['id', 'idperangkat', 'kode', 'kodeperangkat'],
    type: ['type', 'tipe', 'jenis', 'jenisperangkat'],
    name: ['name', 'nama', 'namalokasi', 'label', 'lokasi'],
    lat: ['lat', 'latitude', 'lintang'],
    lon: ['lon', 'lng', 'longitude', 'bujur'],
    pon: ['pon', 'uplink'],
    splitter: ['splitter'],
    used: ['used', 'terpakai', 'portterpakai'],
    total: ['total', 'kapasitas', 'kapasitasport', 'totalport'],
    rx: ['rx', 'redaman', 'dbm'],
    status: ['status', 'statusperangkat'],
    notes: ['notes', 'catatan', 'catatanlapangan'],
    source: ['source', 'sumber', 'asal', 'dari'],
    target: ['target', 'tujuan', 'ke'],
    cableType: ['cabletype', 'jeniskabel', 'tipekabel'],
    cableStatus: ['cablestatus', 'statusjalur', 'statuskabel']
  };
  const columnIndexes = {};
  Object.entries(aliases).forEach(([key, names]) => {
    columnIndexes[key] = headers.findIndex((header) => names.includes(normalizeCsvHeader(header)));
  });
  const getValue = (record, key) => {
    const index = columnIndexes[key];
    return index >= 0 ? (record[index] || '').trim() : '';
  };

  const importedNodes = [];
  const importedLinks = [];
  const validTypes = new Map(NODE_TYPES.map((type) => [type.toLowerCase(), type]));

  records.forEach((record, rowIndex) => {
    const source = getValue(record, 'source');
    const target = getValue(record, 'target');
    if (source && target) {
      importedLinks.push({
        source,
        target,
        type: getValue(record, 'cableType') || 'Distribusi',
        status: getValue(record, 'cableStatus').toUpperCase() === 'CUT' ? 'CUT' : 'OK'
      });
      return;
    }

    const id = getValue(record, 'id');
    const typeInput = getValue(record, 'type') || (id.match(/^(OLT|ODC|ODP|CLOSURE|POLE)(?:-|$)/i) || [])[1];
    const type = validTypes.get((typeInput || '').toLowerCase());
    const lat = Number(getValue(record, 'lat'));
    const lon = Number(getValue(record, 'lon'));
    if (!id || !type || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new Error(`Baris ${rowIndex + 2}: wajib memiliki ID, tipe perangkat, latitude, dan longitude yang valid.`);
    }

    const statusInput = getValue(record, 'status').toUpperCase();
    importedNodes.push({
      id,
      type,
      name: getValue(record, 'name') || id,
      lat,
      lon,
      pon: getValue(record, 'pon'),
      splitter: getValue(record, 'splitter') || '-',
      used: Number(getValue(record, 'used')) || 0,
      total: Number(getValue(record, 'total')) || 0,
      rx: getValue(record, 'rx'),
      status: ['ONLINE', 'LOS', 'POWER'].includes(statusInput) ? statusInput : 'ONLINE',
      notes: getValue(record, 'notes')
    });
  });

  if (!importedNodes.length && !importedLinks.length) {
    throw new Error('Tidak ada baris perangkat atau jalur yang dapat diimpor.');
  }
  return mergeNodesAndLinks(importedNodes, importedLinks);
}

document.getElementById('file-import').addEventListener('change', (event) => {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => {
    try {
      let importedNodes = [];
      if (/\.json$/i.test(file.name)) {
        const data = JSON.parse(String(reader.result));
        if (!Array.isArray(data.nodes) || !Array.isArray(data.links)) {
          throw new Error('Struktur backup JSON tidak valid.');
        }
        if (!data.nodes.length && !data.links.length) {
          throw new Error('Backup tidak berisi perangkat atau jalur.');
        }
        importedNodes = mergeNodesAndLinks(data.nodes, data.links);
      } else if (/\.kml$/i.test(file.name)) {
        importedNodes = importKml(String(reader.result));
      } else if (/\.csv$/i.test(file.name)) {
        importedNodes = importCsv(String(reader.result));
      } else {
        throw new Error('Format file harus CSV, KML, atau JSON.');
      }
      closeInspector();
      saveState();
      focusMapOnNodes(importedNodes);
      alert(`Import berhasil: ${file.name}`);
    } catch (error) {
      console.error(error);
      alert(`Import gagal: ${error.message}`);
    } finally {
      event.target.value = '';
    }
  };
  reader.onerror = () => {
    alert('File tidak dapat dibaca.');
    event.target.value = '';
  };
  reader.readAsText(file);
});

renderMap();
