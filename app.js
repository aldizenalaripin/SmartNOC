// SmartOLT FTTH Map
'use strict';

const STORAGE_NODES = 'smartolt_nodes';
const STORAGE_LINKS = 'smartolt_links';
const NODE_TYPES = ['OLT', 'ODC', 'ODP', 'ROWSET', 'POLE', 'RUMAH'];
const CABLE_TYPES = ['Feeder', 'Distribusi12', 'Distribusi6', 'Distribusi4', 'Dropcore'];

function normalizeCableType(type) {
  const value = String(type || '').trim();
  if (value === 'Distribusi' || /^Distribusi\s*12/i.test(value)) return 'Distribusi12';
  if (/^Distribusi\s*6/i.test(value)) return 'Distribusi6';
  if (/^Distribusi\s*4/i.test(value)) return 'Distribusi4';
  if (value === 'Feeder') return 'Feeder';
  if (value === 'Dropcore') return 'Dropcore';
  return CABLE_TYPES.includes(type) ? type : 'Distribusi12';
}

function getCableTypeLabel(type) {
  const normalizedType = normalizeCableType(type);
  return {
    Feeder: 'Feeder',
    Distribusi12: 'Distribusi 12 Core',
    Distribusi6: 'Distribusi 6 Core',
    Distribusi4: 'Distribusi 4 Core',
    Dropcore: 'Dropcore'
  }[normalizedType];
}

function normalizeNodeType(type) {
  return type === 'CLOSURE' ? 'ROWSET' : type;
}

function isNodeType(type) {
  return NODE_TYPES.includes(normalizeNodeType(type));
}

let nodes = loadStoredArray(STORAGE_NODES);
let links = loadStoredArray(STORAGE_LINKS);
let currentMode = 'select';
let cableStartNodeId = null;
let cableDraftPath = [];
let editingCablePath = false;
let selectedNodeId = null;
let selectedLinkIdx = null;
let selectedCableIndices = new Set();
let supabaseClient = null;
let sharedStateReady = false;
let lastSharedUpdatedAt = null;
let sharedSaveQueue = Promise.resolve();
let sharedSavePending = 0;
let lastSharedRefresh = 0;
let autoSaveEnabled = localStorage.getItem('smartolt_save_mode') === 'auto';
let hasUnsavedChanges = false;
let hasUnsavedLabChanges = false;
let labAutoSaveEnabled = localStorage.getItem('smartolt_network_lab_save_mode') === 'auto';
let accessRole = 'viewer';

const THEME_STORAGE_KEY = 'smartolt_color_theme';
const themeToggleButton = document.getElementById('theme-toggle');

function applyColorTheme(theme) {
  const isLight = theme === 'light';
  document.documentElement.dataset.theme = isLight ? 'light' : 'dark';
  themeToggleButton.textContent = isLight ? '☀️ Tema Terang' : '🌙 Tema Gelap';
  themeToggleButton.title = isLight
    ? 'Tema terang aktif. Klik untuk tema gelap.'
    : 'Tema gelap aktif. Klik untuk tema terang.';
  themeToggleButton.setAttribute('aria-pressed', String(isLight));
}

let savedColorTheme = 'dark';
try {
  savedColorTheme = localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
} catch (error) {
  console.warn('Preferensi tema tidak dapat dibaca.', error);
}
applyColorTheme(savedColorTheme);

themeToggleButton.addEventListener('click', () => {
  const nextTheme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  applyColorTheme(nextTheme);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  } catch (error) {
    console.error('Preferensi tema tidak dapat disimpan.', error);
    setSyncStatus('Preferensi tema gagal disimpan');
  }
});

function canEditMap() {
  return accessRole === 'editor';
}

function setMapAccessRole(role) {
  accessRole = role === 'viewer' ? 'viewer' : 'editor';

  const editSelectors = [
    '#save-mode-select',
    '#btn-save-state',
    '#delete-all-type',
    '#btn-delete-all-nodes',
    'label[title^="Unduh Google Sheets"]',
    '[data-mode="OLT"]',
    '[data-mode="ODC"]',
    '[data-mode="ODP"]',
    '[data-mode="ROWSET"]',
    '[data-mode="POLE"]',
    '[data-mode="RUMAH"]',
    '[data-mode="CABLE"]',
    '[data-mode="CABLE_SELECT"]'
  ];

  document.querySelectorAll(editSelectors.join(',')).forEach((element) => {
    element.hidden = !canEditMap();
  });

  document.querySelectorAll('#form-inspector-node input, #form-inspector-node select, #form-inspector-node textarea, #form-inspector-clients textarea, #insp-cable-type, #insp-cable-status, #btn-save-cable, #btn-delete-node, #btn-delete-cable, #btn-edit-cable-path').forEach((element) => {
    element.disabled = !canEditMap();
  });

  if (!canEditMap()) {
    currentMode = 'select';
    document.querySelectorAll('.tool-btn').forEach((button) => {
      button.classList.toggle('active', button.dataset.mode === 'select');
    });
    const toast = document.getElementById('mode-toast');
    if (toast) {
      toast.innerHTML = 'Mode: <strong>Lihat saja</strong> - Peta dapat dicari dan dilihat, tetapi tidak dapat diedit.';
    }
    cableStartNodeId = null;
    cableDraftPath = [];
    editingCablePath = false;
    cableDraftLayer?.clearLayers();
    cableEditLayer?.clearLayers();
    setSyncStatus('Mode lihat saja');
  }

  renderMap?.();
}

function loadStoredArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.warn(`Data tersimpan "${key}" rusak dan akan diabaikan.`, error);
    return [];
  }
}

function saveState() {
  if (!canEditMap()) {
    setSyncStatus('Mode lihat saja');
    return;
  }
  hasUnsavedChanges = true;
  if (!autoSaveEnabled) {
    setSyncStatus('Perubahan belum disimpan');
    renderMap();
    updateSaveButton();
    return;
  }
  persistState();
}

function persistState() {
  if (!canEditMap()) {
    setSyncStatus('Mode lihat saja');
    return;
  }
  try {
    localStorage.setItem(STORAGE_NODES, JSON.stringify(nodes));
    localStorage.setItem(STORAGE_LINKS, JSON.stringify(links));
    hasUnsavedChanges = false;
  } catch (error) {
    console.error('Gagal menyimpan data ke browser.', error);
    alert('Data gagal disimpan oleh browser. Gunakan fitur Backup untuk menyimpan salinan.');
  }
  if (sharedStateReady) queueSharedStateSave();
  renderMap();
  updateSaveButton();
}

function updateSaveButton() {
  const saveButton = document.getElementById('btn-save-state');
  if (!saveButton) return;
  saveButton.disabled = !hasUnsavedChanges;
  saveButton.textContent = hasUnsavedChanges ? 'Simpan *' : 'Simpan';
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

function getNetworkMarkerLabels(node) {
  return `<small class="network-marker-id">${escapeHtml(node.id)}</small>`
    + `${node.name ? `<small class="network-marker-location">${escapeHtml(node.name)}</small>` : ''}`;
}

function buildSmartIcon(node, isImpacted) {
  if (node.type === 'ROWSET' || node.type === 'CLOSURE') {
    const indicatorColor = node.status === 'LOS' || isImpacted ? '#ef4444' : '#38bdf8';
    return L.divIcon({
      className: 'network-marker-wrapper',
      html: `<div class="network-marker rowset-marker" title="${escapeHtml(node.name || node.id)}">`
        + '<svg class="network-marker-icon rowset-marker-icon" viewBox="0 0 44 32" aria-hidden="true">'
        + '<path d="M1 16h8m26 0h8M2 13l7 3-7 3m40-6-7 3 7 3" fill="none" stroke="#38bdf8" stroke-width="1.5"/>'
        + '<rect x="8" y="6" width="28" height="20" rx="9" fill="#334155" stroke="#0f172a" stroke-width="1.5"/>'
        + '<path d="M13 8v16m18-16v16" stroke="#38bdf8" stroke-width="2"/>'
        + '<path d="M16 10h12m-12 12h12" stroke="#64748b" stroke-width="1"/>'
        + `<circle cx="22" cy="16" r="2" fill="${indicatorColor}"/>`
        + '</svg>' + getNetworkMarkerLabels(node) + '</div>',
      iconSize: [48, 60],
      iconAnchor: [24, 26]
    });
  }

  if (node.type === 'POLE') {
    return L.divIcon({
      className: 'network-marker-wrapper',
      html: `<div class="network-marker pole-marker" title="${escapeHtml(node.name || node.id)}">`
        + '<svg class="network-marker-icon pole-marker-icon" viewBox="0 0 36 36" aria-hidden="true">'
        + '<path d="M18 5v29M6 11h24M9 11v4m9-4v4m9-4v4M12 34h12" fill="none" stroke="#1e293b" stroke-width="3" stroke-linecap="round"/>'
        + '<path d="M18 5v29M6 11h24" fill="none" stroke="#facc15" stroke-width="2" stroke-linecap="round"/>'
        + '</svg>' + getNetworkMarkerLabels(node) + '</div>',
      iconSize: [44, 60],
      iconAnchor: [22, 36]
    });
  }

  if (node.type === 'OLT') {
    const indicatorColor = node.status === 'LOS' || isImpacted
      ? '#ef4444'
      : node.status === 'POWER' ? '#f97316' : '#10b981';
    return L.divIcon({
      className: 'network-marker-wrapper',
      html: `<div class="network-marker olt-marker" title="${escapeHtml(node.name || node.id)}">`
        + '<svg class="network-marker-icon olt-marker-icon" viewBox="0 0 50 32" aria-hidden="true">'
        + '<rect x="1" y="5" width="48" height="22" rx="2" fill="#1e293b" stroke="#0f172a" stroke-width="1.5"/>'
        + '<rect x="3" y="7" width="44" height="18" rx="1" fill="#cbd5e1" stroke="#64748b" stroke-width="1"/>'
        + '<text x="5" y="14" fill="#0f172a" font-size="4.3" font-weight="700">HIOSO</text>'
        + '<text x="5" y="20" fill="#334155" font-size="3.5">OLT</text>'
        + `<circle cx="19" cy="11" r="1.2" fill="${indicatorColor}"/>`
        + '<circle cx="22" cy="11" r="1.2" fill="#64748b"/>'
        + '<rect x="26" y="13" width="4" height="7" rx="1" fill="#0f172a"/>'
        + '<rect x="31" y="13" width="4" height="7" rx="1" fill="#0f172a"/>'
        + '<rect x="36" y="13" width="4" height="7" rx="1" fill="#0f172a"/>'
        + '<rect x="41" y="13" width="4" height="7" rx="1" fill="#0f172a"/>'
        + '<path d="M27 17h2m3-2h2m3 2h2m3-2h2" stroke="#f59e0b" stroke-width="1"/>'
        + '</svg>' + getNetworkMarkerLabels(node) + '</div>',
      iconSize: [50, 60],
      iconAnchor: [25, 30]
    });
  }

  if (node.type === 'RUMAH') {
    return L.divIcon({
      className: 'house-marker-wrapper',
      html: `<div class="house-marker" title="${escapeHtml(node.name || node.id)}"><span aria-hidden="true">🏠</span><small>${escapeHtml(node.id)}</small></div>`,
      iconSize: [36, 42],
      iconAnchor: [18, 38]
    });
  }

  if (node.type === 'ODP') {
    const isFull = Number(node.total) > 0 && Number(node.used) >= Number(node.total);
    const isLos = node.status === 'LOS' || isImpacted;
    const indicatorColor = isLos
      ? '#ef4444'
      : node.status === 'POWER' ? '#f97316' : '#10b981';
    const boxColor = isLos ? '#ef4444' : node.status === 'POWER' ? '#f97316' : '#e2e8f0';
    const detailColor = isLos || node.status === 'POWER' ? '#fff' : '#64748b';
    return L.divIcon({
      className: 'network-marker-wrapper',
      html: `<div class="network-marker odp-marker" title="${escapeHtml(node.name || node.id)}">`
        + `${isFull ? '<small class="odp-full-label">PENUH</small>' : ''}`
        + `<svg class="network-marker-icon" viewBox="0 0 36 32" aria-hidden="true">`
        + `<rect x="3" y="2" width="30" height="27" rx="4" fill="${boxColor}" stroke="${isLos ? '#991b1b' : '#1e293b'}" stroke-width="2"/>`
        + `<path d="M7 8h22M8 12h20" stroke="${detailColor}" stroke-width="1.5"/>`
        + `<circle cx="11" cy="20" r="2" fill="${indicatorColor}"/>`
        + '<circle cx="18" cy="20" r="2" fill="#94a3b8"/>'
        + '<circle cx="25" cy="20" r="2" fill="#94a3b8"/>'
        + '<path d="M11 24v3m7-3v3m7-3v3" stroke="#334155" stroke-width="1.5"/>'
        + `</svg>${getNetworkMarkerLabels(node)}</div>`,
      iconSize: [44, 60],
      iconAnchor: [22, 30]
    });
  }

  const isAlert = node.status === 'LOS' || isImpacted;

  let background = '#10b981';
  if (node.type === 'ODC') background = '#f59e0b';
  else if (node.type === 'ROWSET') background = '#0ea5e9';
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
  const cablePalette = {
    Feeder: '#ef4444',
    Distribusi12: '#38bdf8',
    Distribusi6: '#ffffff',
    Distribusi4: '#111827',
    Dropcore: '#10b981'
  };

  links.forEach((link, index) => {
    const source = nodeMap[link.source];
    const target = nodeMap[link.target];
    if (!source || !target) return;

    const path = getCablePath(link, source, target);
    const distance = getPathDistance(path);
    if (Number.isFinite(distance)) totalMeters += distance;

    link.type = normalizeCableType(link.type);
    const isCut = link.status === 'CUT';
    const isBulkSelected = selectedCableIndices.has(index);
    const polyline = L.polyline(path, {
      color: isBulkSelected ? '#facc15' : isCut ? '#ef4444' : cablePalette[link.type] || '#94a3b8',
      weight: isBulkSelected ? 7 : link.type === 'Feeder' ? 5 : 3.5,
      dashArray: isCut ? '8, 8' : null
    });

    polyline.bindTooltip(
      `${isCut ? 'PUTUS: ' : ''}[${escapeHtml(getCableTypeLabel(link.type))}] ${escapeHtml(source.id)} -> ${escapeHtml(target.id)} (${distance.toFixed(1)} m)`
    );
    polyline.on('click', (event) => {
      L.DomEvent.stopPropagation(event);
      if (currentMode === 'CABLE_SELECT') {
        if (selectedCableIndices.has(index)) selectedCableIndices.delete(index);
        else selectedCableIndices.add(index);
        renderMap();
        return;
      }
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
      draggable: canEditMap() && currentMode === 'select'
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
      else if (currentMode === 'CABLE_SELECT') return;
      else openNodeInspector(node.id);
    });

    marker.on('dragend', (event) => {
      const position = event.target.getLatLng();
      node.lat = Number(position.lat.toFixed(6));
      node.lon = Number(position.lng.toFixed(6));
      saveState(false);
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
  document.getElementById('bulk-cable-count').textContent =
    `${selectedCableIndices.size} kabel dipilih`;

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
          `${link.status === 'CUT' ? 'PUTUS: ' : ''}[${escapeHtml(getCableTypeLabel(link.type))}] `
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
  if (!canEditMap() && !['MEASURE', 'STREETVIEW'].includes(currentMode)) return;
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
  if (currentMode === 'ODP') newNode.clients = [];
  nodes.push(newNode);
  saveState(currentMode !== 'ODP');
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
    links[duplicateIndex].type = normalizeCableType(document.getElementById('active-cable-type').value);
  } else {
    links.push({
      source: cableStartNodeId,
      target: node.id,
      type: normalizeCableType(document.getElementById('active-cable-type').value),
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
    if (!canEditMap() && button.dataset.mode !== 'select'
      && button.dataset.mode !== 'MEASURE'
      && button.dataset.mode !== 'STREETVIEW') {
      return;
    }
    document.querySelectorAll('.tool-btn').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    currentMode = button.dataset.mode;
    if (currentMode === 'CABLE_SELECT') closeInspector();
    cableStartNodeId = null;
    cableDraftPath = [];
    selectedCableIndices.clear();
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
    const cableBulkBar = document.getElementById('cable-bulk-bar');
    const measurePanel = document.getElementById('distance-measure-panel');
    const toast = document.getElementById('mode-toast');

    cableBar.classList.toggle('hidden', currentMode !== 'CABLE');
    cableBulkBar.classList.toggle('hidden', currentMode !== 'CABLE_SELECT');
    measurePanel.classList.toggle('hidden', currentMode !== 'MEASURE');

    if (currentMode === 'CABLE') {
      document.getElementById('cable-step-hint').textContent =
        'Klik pin awal, titik jalan, lalu pin tujuan...';
      toast.innerHTML = 'Mode: <strong>Tarik Kabel</strong> - Klik pin awal, titik-titik jalan, lalu pin tujuan.';
    } else if (currentMode === 'MEASURE') {
      toast.innerHTML = 'Mode: <strong>Ukur Jalan</strong> - Klik beberapa titik mengikuti jalan untuk menghitung jarak.';
    } else if (currentMode === 'STREETVIEW') {
      toast.innerHTML = 'Mode: <strong>Street View</strong> - Klik lokasi di peta untuk membuka Google Street View.';
    } else if (currentMode === 'CABLE_SELECT') {
      toast.innerHTML = 'Mode: <strong>Pilih Kabel</strong> - Klik beberapa kabel, lalu ubah tipe hanya untuk pilihan.';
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
  document.getElementById('inspector-tabs').classList.toggle('hidden', normalizeNodeType(node.type) !== 'ODP');
  setInspectorTab('details');
  document.getElementById('form-inspector-node').classList.remove('hidden');
  document.getElementById('form-inspector-clients').classList.add('hidden');
  document.getElementById('inspector-cable-body').classList.add('hidden');

  document.getElementById('insp-badge').textContent = normalizeNodeType(node.type);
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
  document.getElementById('insp-clients').value = Array.isArray(node.clients)
    ? node.clients.join('\n')
    : typeof node.clients === 'string' ? node.clients : '';
  document.getElementById('insp-notes').value = node.notes || '';
}

function setInspectorTab(tab) {
  const showClients = tab === 'clients';
  document.getElementById('form-inspector-node').classList.toggle('hidden', showClients);
  document.getElementById('form-inspector-clients').classList.toggle('hidden', !showClients);
  document.querySelectorAll('.inspector-tab').forEach((button) => {
    const active = button.dataset.inspectorTab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

document.querySelectorAll('.inspector-tab').forEach((button) => {
  button.addEventListener('click', () => setInspectorTab(button.dataset.inspectorTab));
});

document.getElementById('form-inspector-node').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canEditMap()) return;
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
  saveState(false);
});

document.getElementById('form-inspector-clients').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canEditMap()) return;
  const node = nodes.find((item) => item.id === selectedNodeId);
  if (!node || normalizeNodeType(node.type) !== 'ODP') {
    alert('ODP tidak ditemukan. Buka kembali detail ODP sebelum menyimpan nama client.');
    return;
  }

  node.clients = document.getElementById('insp-clients').value
    .split(/\r?\n/)
    .map((client) => client.trim())
    .filter(Boolean);
  saveState(false);
});

function deleteSelectedItem() {
  if (!canEditMap()) return;
  if (selectedNodeId) {
    if (!confirm(`Hapus ${selectedNodeId} beserta jalur kabelnya?`)) return;
    nodes = nodes.filter((node) => node.id !== selectedNodeId);
    links = links.filter((link) => link.source !== selectedNodeId && link.target !== selectedNodeId);
    closeInspector();
    saveState();
    return;
  }

  if (selectedLinkIdx !== null && links[selectedLinkIdx]) {
    const link = links[selectedLinkIdx];
    if (!confirm(`Hapus kabel ${link.source} -> ${link.target}?`)) return;
    links.splice(selectedLinkIdx, 1);
    closeInspector();
    saveState();
  }
}

document.getElementById('btn-delete-node').addEventListener('click', deleteSelectedItem);
document.getElementById('btn-delete-cable').addEventListener('click', deleteSelectedItem);

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Backspace' || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target;
  if (target instanceof HTMLElement
    && (target.isContentEditable || target.matches('input, textarea, select, button'))) return;
  if (!selectedNodeId && selectedLinkIdx === null) return;
  event.preventDefault();
  deleteSelectedItem();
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
  document.getElementById('inspector-tabs').classList.add('hidden');
  document.getElementById('form-inspector-node').classList.add('hidden');
  document.getElementById('form-inspector-clients').classList.add('hidden');
  document.getElementById('inspector-cable-body').classList.remove('hidden');

  document.getElementById('insp-badge').textContent = 'KABEL';
  document.getElementById('insp-title').textContent = `${link.source} -> ${link.target}`;
  document.getElementById('cable-route-text').textContent = `${link.source} ke ${link.target}`;
  updateCableInspectorDistance(distance);
  document.getElementById('insp-cable-type').value = normalizeCableType(link.type);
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
  links[selectedLinkIdx].type = normalizeCableType(document.getElementById('insp-cable-type').value);
  links[selectedLinkIdx].status = document.getElementById('insp-cable-status').value;
  saveState(false);
});

document.getElementById('btn-apply-bulk-cable-type').addEventListener('click', () => {
  const selectedIndices = Array.from(selectedCableIndices)
    .filter((index) => Number.isInteger(index) && links[index]);
  if (!selectedIndices.length) {
    alert('Pilih satu atau beberapa kabel di peta terlebih dahulu.');
    return;
  }

  const cableType = document.getElementById('bulk-cable-type').value;
  selectedIndices.forEach((index) => {
    links[index].type = normalizeCableType(cableType);
  });
  selectedCableIndices.clear();
  saveState(false);
});

document.getElementById('btn-clear-cable-selection').addEventListener('click', () => {
  selectedCableIndices.clear();
  renderMap();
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

const inspectorPanel = document.getElementById('inspector-panel');
const inspectorHeader = inspectorPanel.querySelector('.inspector-header');
let inspectorDrag = null;

inspectorHeader.addEventListener('pointerdown', (event) => {
  if (event.target.closest('button')) return;

  const panelRect = inspectorPanel.getBoundingClientRect();
  inspectorDrag = {
    pointerId: event.pointerId,
    offsetX: event.clientX - panelRect.left,
    offsetY: event.clientY - panelRect.top
  };
  inspectorHeader.setPointerCapture(event.pointerId);
  inspectorPanel.style.left = `${panelRect.left}px`;
  inspectorPanel.style.top = `${panelRect.top}px`;
  inspectorPanel.style.right = 'auto';
  inspectorPanel.style.bottom = 'auto';
});

inspectorHeader.addEventListener('pointermove', (event) => {
  if (!inspectorDrag || inspectorDrag.pointerId !== event.pointerId) return;

  const maxLeft = Math.max(0, window.innerWidth - inspectorPanel.offsetWidth);
  const maxTop = Math.max(0, window.innerHeight - inspectorPanel.offsetHeight);
  const left = Math.min(maxLeft, Math.max(0, event.clientX - inspectorDrag.offsetX));
  const top = Math.min(maxTop, Math.max(0, event.clientY - inspectorDrag.offsetY));
  inspectorPanel.style.left = `${left}px`;
  inspectorPanel.style.top = `${top}px`;
});

function stopInspectorDrag(event) {
  if (!inspectorDrag || inspectorDrag.pointerId !== event.pointerId) return;
  inspectorDrag = null;
  if (inspectorHeader.hasPointerCapture(event.pointerId)) {
    inspectorHeader.releasePointerCapture(event.pointerId);
  }
}

inspectorHeader.addEventListener('pointerup', stopInspectorDrag);
inspectorHeader.addEventListener('pointercancel', stopInspectorDrag);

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
  const exportNodes = nodes.map((node) => ({ ...node, type: normalizeNodeType(node.type) }));
  downloadBlob(JSON.stringify({ nodes: exportNodes, links }, null, 2), 'smartolt_ftth_map.json', 'application/json');
});

document.getElementById('btn-export-kml').addEventListener('click', () => {
  const mapById = Object.fromEntries(nodes.map((node) => [node.id, node]));
  let body = '';

  nodes.forEach((node) => {
    body += `<Placemark><name>${escapeXml(`[${normalizeNodeType(node.type)}] ${node.id} - ${node.name || ''}`)}</name>`
      + `<description>${escapeXml(node.notes || '')}</description>`
      + `<Point><coordinates>${Number(node.lon)},${Number(node.lat)},0</coordinates></Point></Placemark>`;
  });

  links.forEach((link) => {
    const source = mapById[link.source];
    const target = mapById[link.target];
    if (source && target) {
      body += `<Placemark><name>${escapeXml(`${getCableTypeLabel(link.type)}: ${source.id}-${target.id}`)}</name>`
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
    if (!isNodeType(node.type)) return;
    const lat = Number(node.lat);
    const lon = Number(node.lon);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90
      || !Number.isFinite(lon) || lon < -180 || lon > 180) return;
    nodeById.set(node.id, {
      ...node,
      type: normalizeNodeType(node.type),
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
    const type = normalizeCableType(link.type);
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

  const inferNodeType = (name) => {
    const normalizedName = String(name || '').trim().toUpperCase();
    if (/^(?:\[)?OLT(?:\]|[\s_-]|$)/.test(normalizedName)) return 'OLT';
    if (/^(?:\[)?ODC(?:\]|[\s_-]|$)|\bODC\b|\bODC-/.test(normalizedName)) return 'ODC';
    if (/^(?:\[)?ODP(?:\]|[\s_-]|$)|\bODP\b/.test(normalizedName)) return 'ODP';
    if (/^(?:\[)?(?:ROWSET|CLOSURE|ROSET)(?:\]|[\s_-]|$)/.test(normalizedName)) return 'ROWSET';
    if (/^(?:BN-|ST-|P-)/.test(normalizedName)) return 'POLE';
    if (/^POP\b/.test(normalizedName)) return 'ODP';
    if (/^(?:\[)?(?:POLE|TIANG)(?:\]|[\s_-]|$)|\b(?:POLE|TIANG)\b/.test(normalizedName)) return 'POLE';
    if (/^(?:\[)?(?:RUMAH|HOUSE)(?:\]|[\s_-]|$)|\b(?:RUMAH|HOUSE)\b/.test(normalizedName)) return 'RUMAH';
    return null;
  };

  const isIndonesianCoordinate = (lat, lon) =>
    lat >= -11 && lat <= 6 && lon >= 95 && lon <= 141;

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
      if (!isIndonesianCoordinate(lat, lon)) return;

      const name = (firstByLocalName(placemark, 'name')?.textContent || '').trim();
      const match = name.match(/^\[(OLT|ODC|ODP|CLOSURE|ROWSET|POLE|RUMAH)\]\s+([^\s]+)/);
      const detectedType = inferNodeType(name);
      const type = normalizeNodeType(match?.[1] || detectedType || 'RUMAH');
      const candidateId = match?.[2]
        || (name && !/^untitled(?: placemark)?$/i.test(name) ? name : '');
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
        name: name.replace(/^\[(?:OLT|ODC|ODP|CLOSURE|ROWSET|POLE|RUMAH)\]\s+[^\s]+\s*-?\s*/, '').trim() || id,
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
      const typeMatch = label.match(/^(Feeder|Distribusi\s*(12|6|4)\s*Core|Distribusi|Dropcore)/i);
      let importedType = 'Distribusi12';
      if (/^Feeder/i.test(typeMatch?.[0] || '')) importedType = 'Feeder';
      else if (/Distribusi\s*6/i.test(typeMatch?.[0] || '')) importedType = 'Distribusi6';
      else if (/Distribusi\s*4/i.test(typeMatch?.[0] || '')) importedType = 'Distribusi4';
      else if (/^Dropcore/i.test(typeMatch?.[0] || '')) importedType = 'Dropcore';
      importedLinks.push({
        source: sourceId,
        target: targetId,
        type: importedType,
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
  validTypes.set('closure', 'ROWSET');

  records.forEach((record, rowIndex) => {
    const source = getValue(record, 'source');
    const target = getValue(record, 'target');
    if (source && target) {
      importedLinks.push({
        source,
        target,
        type: normalizeCableType(getValue(record, 'cableType')),
        status: getValue(record, 'cableStatus').toUpperCase() === 'CUT' ? 'CUT' : 'OK'
      });
      return;
    }

    const id = getValue(record, 'id');
    const typeInput = getValue(record, 'type') || (id.match(/^(OLT|ODC|ODP|CLOSURE|ROWSET|POLE|RUMAH)(?:-|$)/i) || [])[1];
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
  if (!canEditMap()) {
    event.target.value = '';
    alert('Import hanya bisa dilakukan saat login sebagai editor.');
    return;
  }
  const file = event.target.files[0];
  if (!file) return;
  if (!confirm('Import akan mengganti seluruh pekerjaan lama. Lanjutkan?')) {
    event.target.value = '';
    return;
  }

  const reader = new FileReader();
  reader.onload = () => {
    const previousNodes = JSON.parse(JSON.stringify(nodes));
    const previousLinks = JSON.parse(JSON.stringify(links));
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
        nodes = [];
        links = [];
        importedNodes = mergeNodesAndLinks(data.nodes, data.links);
      } else if (/\.kml$/i.test(file.name)) {
        nodes = [];
        links = [];
        importedNodes = importKml(String(reader.result));
      } else if (/\.csv$/i.test(file.name)) {
        nodes = [];
        links = [];
        importedNodes = importCsv(String(reader.result));
      } else {
        throw new Error('Format file harus CSV, KML, atau JSON.');
      }
      closeInspector();
      saveState();
      focusMapOnNodes(importedNodes);
      alert(`Import berhasil: ${file.name}`);
    } catch (error) {
      nodes = previousNodes;
      links = previousLinks;
      renderMap();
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

document.getElementById('btn-save-state').addEventListener('click', () => {
  if (!hasUnsavedChanges) return;
  persistState(false);
  setSyncStatus(autoSaveEnabled ? 'Tersimpan otomatis' : 'Perubahan disimpan manual');
});

const saveModeSelect = document.getElementById('save-mode-select');
saveModeSelect.value = autoSaveEnabled ? 'auto' : 'manual';
saveModeSelect.addEventListener('change', () => {
  autoSaveEnabled = saveModeSelect.value === 'auto';
  localStorage.setItem('smartolt_save_mode', saveModeSelect.value);
  if (autoSaveEnabled && hasUnsavedChanges) {
    persistState(false);
  } else if (!autoSaveEnabled) {
    setSyncStatus(hasUnsavedChanges ? 'Perubahan belum disimpan' : 'Mode simpan manual');
  }
});

document.getElementById('btn-delete-all-nodes').addEventListener('click', () => {
  if (!canEditMap()) return;
  const selectedType = document.getElementById('delete-all-type').value;
  const selectedNodes = nodes.filter((node) => normalizeNodeType(node.type) === selectedType);
  if (!selectedNodes.length) {
    alert(`Tidak ada ${selectedType} untuk dihapus.`);
    return;
  }
  if (!confirm(`Hapus seluruh ${selectedNodes.length} ${selectedType} beserta kabel yang terhubung?`)) return;
  const removedIds = new Set(selectedNodes.map((node) => node.id));
  nodes = nodes.filter((node) => normalizeNodeType(node.type) !== selectedType);
  links = links.filter((link) => !removedIds.has(link.source) && !removedIds.has(link.target));
  selectedCableIndices.clear();
  closeInspector();
  saveState(false);
});

window.addEventListener('paste', (event) => {
  if (!canEditMap()) return;
  if (!networkLabSection.classList.contains('hidden')) return;
  const text = event.clipboardData?.getData('text')?.trim();
  if (!text || !(text.startsWith('{') || text.startsWith('['))) return;
  if (!confirm('Data dari clipboard akan mengganti seluruh pekerjaan lama. Lanjutkan?')) return;

  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data.nodes) || !Array.isArray(data.links)) {
      throw new Error('Format backup JSON harus berisi nodes dan links.');
    }
    if (!data.nodes.length && !data.links.length) {
      throw new Error('Backup tidak berisi perangkat atau jalur.');
    }
    nodes = [];
    links = [];
    const importedNodes = mergeNodesAndLinks(data.nodes, data.links);
    closeInspector();
    saveState();
    focusMapOnNodes(importedNodes);
    alert('Backup dari clipboard berhasil diimpor.');
  } catch (error) {
    console.error(error);
    alert(`Import clipboard gagal: ${error.message}`);
  }
});

window.addEventListener('beforeunload', (event) => {
  if (!hasUnsavedChanges && !hasUnsavedLabChanges && (!sharedStateReady || sharedSavePending === 0)) return;
  event.preventDefault();
  event.returnValue = '';
});

updateSaveButton();
renderMap();

const smartNavbar = document.querySelector('.smart-navbar');
const appSidebar = document.querySelector('.app-sidebar');
const networkLabSection = document.getElementById('network-lab');

function syncFixedAppSections() {
  const top = `${smartNavbar.getBoundingClientRect().height}px`;
  const isMobileNavigation = window.matchMedia('(max-width: 560px)').matches;
  appSidebar.style.top = isMobileNavigation
    ? `${window.innerHeight - appSidebar.offsetHeight}px`
    : top;
  appSidebar.style.bottom = isMobileNavigation ? 'auto' : '';
  networkLabSection.style.top = top;
}

syncFixedAppSections();
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(syncFixedAppSections).observe(smartNavbar);
}
window.addEventListener('resize', syncFixedAppSections);

function switchAppSection(section) {
  const isLab = section === 'lab';
  document.querySelectorAll('.sidebar-menu').forEach((button) => {
    const active = button.dataset.section === section;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });

  document.querySelector('.workspace').classList.toggle('hidden', isLab);
  document.getElementById('network-lab').classList.toggle('hidden', !isLab);
  document.querySelector('.smart-navbar .nav-right').classList.toggle('lab-nav-hidden', isLab);
  syncFixedAppSections();

  if (isLab) {
    requestAnimationFrame(redrawLabCables);
  } else {
    setTimeout(() => map.invalidateSize(), 0);
  }
}

document.querySelectorAll('.sidebar-menu').forEach((button) => {
  button.addEventListener('click', () => switchAppSection(button.dataset.section));
});

const LAB_STORAGE_KEY = 'smartolt_network_lab';
const LAB_DASHBOARDS_STORAGE_KEY = 'smartolt_network_lab_dashboards';
const LAB_ACTIVE_DASHBOARD_KEY = 'smartolt_network_lab_active_dashboard';
const LAB_SAVE_MODE_KEY = 'smartolt_network_lab_save_mode';
const DEFAULT_LAB_CANVAS_WIDTH = 2400;
const DEFAULT_LAB_CANVAS_HEIGHT = 1800;
const DEFAULT_LAB_ZOOM = 1;
const MIN_LAB_ZOOM = 0.25;
const MAX_LAB_ZOOM = 2;
const LAB_ZOOM_STEP = 0.1;
const labViewport = document.getElementById('lab-canvas');
const labCanvas = document.getElementById('lab-board');
const labCableLayer = document.getElementById('lab-cable-layer');
const labDeviceMenu = document.getElementById('lab-device-menu');
const labCableMenu = document.getElementById('lab-cable-menu');
const labCableStatusSelect = document.getElementById('lab-cable-status');
const labPortSelectDialog = document.getElementById('lab-port-select-dialog');
const labPortSelectForm = document.getElementById('lab-port-select-form');
const labPortSelect = document.getElementById('lab-port-select');
const labPortSelectSideField = document.getElementById('lab-port-side-field');
const labPortSelectSide = document.getElementById('lab-port-side');
const labDeviceDialog = document.getElementById('lab-device-dialog');
const labDeviceForm = document.getElementById('lab-device-form');
const labSaveModeSelect = document.getElementById('lab-save-mode');
const labDashboardSelect = document.getElementById('lab-dashboard-select');
const labCanvasWidthInput = document.getElementById('lab-canvas-width');
const labCanvasHeightInput = document.getElementById('lab-canvas-height');
const labZoomLabel = document.getElementById('lab-zoom-label');
const labZoomOutButton = document.getElementById('lab-zoom-out');
const labZoomInButton = document.getElementById('lab-zoom-in');
labSaveModeSelect.value = labAutoSaveEnabled ? 'auto' : 'manual';
let labCableStartId = null;
let labCableStartPort = null;
let labCableStartSide = null;
let labCableType = null;
let labDeviceCount = 0;
let pendingLabDeviceType = null;
let editingLabDevice = null;
let labDashboards = [];
let activeLabDashboardId = '';
let labZoom = DEFAULT_LAB_ZOOM;
let labDeviceClipboard = null;
let labPasteCount = 0;
let labPanPointerId = null;
let labPanStartX = 0;
let labPanStartY = 0;
let labPanStartScrollLeft = 0;
let labPanStartScrollTop = 0;
let labSpacePressed = false;
let labSelectionPointerId = null;
let labSelectionStart = null;
let labSelectionBox = null;
let labSelectionBaseIds = new Set();
let labCableRedrawScheduled = false;
const labUndoStacks = new Map();
const labUndoSnapshots = new Map();

function applyLabZoom(requestedZoom) {
  labZoom = Math.max(MIN_LAB_ZOOM, Math.min(MAX_LAB_ZOOM, requestedZoom));
  labZoom = Math.round(labZoom * 100) / 100;
  labCanvas.style.zoom = String(labZoom);
  labZoomLabel.textContent = `${Math.round(labZoom * 100)}%`;
  labZoomOutButton.disabled = labZoom <= MIN_LAB_ZOOM;
  labZoomInButton.disabled = labZoom >= MAX_LAB_ZOOM;
}

function setLabZoom(requestedZoom) {
  const nextZoom = Math.max(MIN_LAB_ZOOM, Math.min(MAX_LAB_ZOOM, requestedZoom));
  if (nextZoom === labZoom) return;
  applyLabZoom(nextZoom);
  markLabChanged();
  scheduleLabCableRedraw();
}

labViewport.addEventListener('wheel', (event) => {
  if (!event.ctrlKey) return;
  event.preventDefault();
  setLabZoom(labZoom + (event.deltaY < 0 ? LAB_ZOOM_STEP : -LAB_ZOOM_STEP));
}, { passive: false });

labZoomOutButton.addEventListener('click', () => setLabZoom(labZoom - LAB_ZOOM_STEP));
labZoomInButton.addEventListener('click', () => setLabZoom(labZoom + LAB_ZOOM_STEP));

function startLabCanvasPan(event) {
  if ((event.button !== 1 && !(event.button === 0 && labSpacePressed))
    || event.pointerType !== 'mouse'
    || labCableStatusMode || document.body.classList.contains('lab-cable-mode')) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('.lab-device, .lab-cable-layer, button, input, select')) return;

  labPanPointerId = event.pointerId;
  labPanStartX = event.clientX;
  labPanStartY = event.clientY;
  labPanStartScrollLeft = labViewport.scrollLeft;
  labPanStartScrollTop = labViewport.scrollTop;
  labViewport.classList.add('lab-panning');
  labViewport.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function getLabBoardPoint(clientX, clientY) {
  const bounds = labCanvas.getBoundingClientRect();
  return {
    x: (clientX - bounds.left) / labZoom,
    y: (clientY - bounds.top) / labZoom
  };
}

function startLabCanvasSelection(event) {
  if (event.button !== 0 || event.pointerType !== 'mouse' || labSpacePressed
    || labCableStatusMode || document.body.classList.contains('lab-cable-mode')) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('.lab-device, .lab-cable-layer, button, input, select')) return;

  labSelectionPointerId = event.pointerId;
  labSelectionStart = getLabBoardPoint(event.clientX, event.clientY);
  labSelectionBaseIds = new Set(
    event.shiftKey
      ? [...labCanvas.querySelectorAll('.lab-device.selected')].map((device) => device.dataset.deviceId)
      : []
  );
  if (!event.shiftKey) {
    labCanvas.querySelectorAll('.lab-device.selected').forEach((device) => {
      device.classList.remove('selected');
    });
  }
  labSelectionBox = document.createElement('div');
  labSelectionBox.className = 'lab-selection-box';
  labCanvas.appendChild(labSelectionBox);
  labViewport.focus({ preventScroll: true });
  labViewport.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function moveLabCanvasSelection(event) {
  if (event.pointerId !== labSelectionPointerId || !labSelectionStart || !labSelectionBox) return;
  const current = getLabBoardPoint(event.clientX, event.clientY);
  const left = Math.min(labSelectionStart.x, current.x);
  const top = Math.min(labSelectionStart.y, current.y);
  const right = Math.max(labSelectionStart.x, current.x);
  const bottom = Math.max(labSelectionStart.y, current.y);
  labSelectionBox.style.left = `${left}px`;
  labSelectionBox.style.top = `${top}px`;
  labSelectionBox.style.width = `${right - left}px`;
  labSelectionBox.style.height = `${bottom - top}px`;

  labCanvas.querySelectorAll('.lab-device').forEach((device) => {
    const deviceLeft = Number.parseFloat(device.style.left) || 0;
    const deviceTop = Number.parseFloat(device.style.top) || 0;
    const bounds = device.getBoundingClientRect();
    const deviceRight = deviceLeft + bounds.width / labZoom;
    const deviceBottom = deviceTop + bounds.height / labZoom;
    const intersects = left <= deviceRight && right >= deviceLeft
      && top <= deviceBottom && bottom >= deviceTop;
    device.classList.toggle(
      'selected',
      intersects || labSelectionBaseIds.has(device.dataset.deviceId)
    );
  });
  event.preventDefault();
}

function stopLabCanvasSelection(event) {
  if (event.pointerId !== labSelectionPointerId) return;
  labSelectionPointerId = null;
  labSelectionStart = null;
  labSelectionBaseIds.clear();
  labSelectionBox?.remove();
  labSelectionBox = null;
}

function moveLabCanvasPan(event) {
  if (event.pointerId !== labPanPointerId) return;
  labViewport.scrollLeft = labPanStartScrollLeft - (event.clientX - labPanStartX);
  labViewport.scrollTop = labPanStartScrollTop - (event.clientY - labPanStartY);
  event.preventDefault();
}

function stopLabCanvasPan(event) {
  if (event.pointerId !== labPanPointerId) return;
  labPanPointerId = null;
  labViewport.classList.remove('lab-panning');
}

window.addEventListener('keydown', (event) => {
  if (event.code !== 'Space' || document.getElementById('network-lab').classList.contains('hidden')) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, button, [contenteditable="true"]')) return;
  labSpacePressed = true;
  labViewport.classList.add('lab-space-pan');
  event.preventDefault();
});

window.addEventListener('keyup', (event) => {
  if (event.code !== 'Space') return;
  labSpacePressed = false;
  labViewport.classList.remove('lab-space-pan');
});

window.addEventListener('blur', () => {
  labSpacePressed = false;
  labViewport.classList.remove('lab-space-pan');
});

labViewport.addEventListener('pointerdown', startLabCanvasPan);
labViewport.addEventListener('pointerdown', startLabCanvasSelection);
labViewport.addEventListener('pointermove', moveLabCanvasPan);
labViewport.addEventListener('pointermove', moveLabCanvasSelection);
labViewport.addEventListener('pointerup', stopLabCanvasPan);
labViewport.addEventListener('pointerup', stopLabCanvasSelection);
labViewport.addEventListener('pointercancel', stopLabCanvasPan);
labViewport.addEventListener('pointercancel', stopLabCanvasSelection);
labViewport.addEventListener('lostpointercapture', stopLabCanvasPan);
labViewport.addEventListener('lostpointercapture', stopLabCanvasSelection);

labSaveModeSelect.addEventListener('change', () => {
  labAutoSaveEnabled = labSaveModeSelect.value === 'auto';
  try {
    localStorage.setItem(LAB_SAVE_MODE_KEY, labAutoSaveEnabled ? 'auto' : 'manual');
  } catch (error) {
    console.error('Gagal menyimpan pilihan mode Network Lab.', error);
    updateLabSaveControls('Pilihan mode gagal disimpan', true);
    return;
  }
  if (labAutoSaveEnabled && hasUnsavedLabChanges) {
    saveLabState();
  } else {
    updateLabSaveControls();
  }
});

document.getElementById('lab-save-button').addEventListener('click', () => {
  if (hasUnsavedLabChanges) saveLabState();
});

document.getElementById('lab-paste-device').addEventListener('click', pasteLabDevice);
document.getElementById('lab-copy-device').addEventListener('click', () => {
  if (editingLabDevice) copyLabDevice(editingLabDevice);
});

labPortSelectForm.addEventListener('submit', (event) => {
  event.preventDefault();
  labPortSelectDialog.close('select');
});
document.getElementById('lab-port-select-cancel').addEventListener('click', () => {
  labPortSelectDialog.close('cancel');
});
document.getElementById('lab-port-select-close').addEventListener('click', () => {
  labPortSelectDialog.close('cancel');
});

const labDeviceTemplates = {
  PC: { icon: '💻', name: 'PC' },
  SW: { icon: '▰', name: 'SW1' },
  R1: { icon: '▧', name: 'R1' },
  Server: { icon: '🖥️', name: 'Server' },
  TP_LINK: { image: 'assets/router-tplink.png', name: 'TP-LINK' },
  HUAWEI: { image: 'assets/router-huawei.png', name: 'Huawei' },
  HUAWEI_INTERPRICE: { image: 'assets/huawei-interprice.png?v=20261218-alpha1', name: 'Huawei Interprice' },
  RUIJIE: { image: 'assets/ruijie.png?v=20261218-alpha1', name: 'Ruijie' },
  ROUTERBOARD: { image: 'assets/routerboard.png', name: 'RouterBoard' },
  SWITCH_HUB: { image: 'assets/switch-hub.png', name: 'Switch' },
  CONVERTER_3_PORT: { image: 'assets/converter-3-port.png?v=20261218-alpha1', name: 'Converter 3 Port' },
  FO_CONVERTER: { image: 'assets/converter-fo.png', name: 'Converter' }
};

function isLabConverterType(type) {
  return type === 'FO_CONVERTER' || type === 'CONVERTER_3_PORT';
}

function hidesLabDeviceIp(type) {
  return ['SWITCH_HUB', 'FO_CONVERTER', 'CONVERTER_3_PORT'].includes(type);
}

function loadLabState() {
  try {
    const stored = localStorage.getItem(LAB_STORAGE_KEY);
    if (!stored) return null;
    const state = JSON.parse(stored);
    if (!Array.isArray(state.devices) || !Array.isArray(state.cables)) {
      throw new Error('Format data lab tidak valid.');
    }
    return state;
  } catch (error) {
    console.warn('Data Network Lab tidak dapat dibaca.', error);
    return null;
  }
}

function loadSavedLabDashboards() {
  try {
    const stored = localStorage.getItem(LAB_DASHBOARDS_STORAGE_KEY);
    if (!stored) return null;
    const state = JSON.parse(stored);
    if (!Array.isArray(state.dashboards) || state.dashboards.some((dashboard) => (
      !dashboard
      || typeof dashboard.id !== 'string'
      || typeof dashboard.name !== 'string'
      || !Array.isArray(dashboard.devices)
      || !Array.isArray(dashboard.cables)
    ))) {
      throw new Error('Format dashboard wisata tidak valid.');
    }
    return state.dashboards;
  } catch (error) {
    console.warn('Dashboard Network Lab tidak dapat dibaca.', error);
    return null;
  }
}

function createLabDashboardId() {
  return `wisata-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function getActiveLabDashboard() {
  return labDashboards.find((dashboard) => dashboard.id === activeLabDashboardId) || null;
}

function applyLabCanvasDimensions(width, height) {
  labCanvas.style.width = `${width}px`;
  labCanvas.style.height = `${height}px`;
  labCableLayer.setAttribute('width', String(width));
  labCableLayer.setAttribute('height', String(height));
  labCanvasWidthInput.value = String(width);
  labCanvasHeightInput.value = String(height);
}

function captureActiveLabDashboard() {
  const dashboard = getActiveLabDashboard();
  if (!dashboard) return;
  dashboard.canvasWidth = Number.parseFloat(labCanvas.style.width) || DEFAULT_LAB_CANVAS_WIDTH;
  dashboard.canvasHeight = Number.parseFloat(labCanvas.style.height) || DEFAULT_LAB_CANVAS_HEIGHT;
  dashboard.zoom = labZoom;
  dashboard.devices = [...labCanvas.querySelectorAll('.lab-device')].map((device) => ({
    id: device.dataset.deviceId,
    type: device.dataset.deviceType,
    name: device.dataset.customName,
    iconScale: Number(device.dataset.iconScale) || 1,
    left: Number.parseFloat(device.style.left) || 0,
    top: Number.parseFloat(device.style.top) || 0,
    config: device.labConfig || {}
  }));
  dashboard.cables = [...labCableLayer.querySelectorAll('line')].map((line) => ({
    start: line.dataset.start,
    end: line.dataset.end,
    type: line.dataset.cableType,
    startPort: Number(line.dataset.startPort) || null,
    endPort: Number(line.dataset.endPort) || null,
    startPortSide: line.dataset.startPortSide || null,
    endPortSide: line.dataset.endPortSide || null,
    broken: line.dataset.broken === 'true'
  }));
}

function saveLabState() {
  captureActiveLabDashboard();

  try {
    localStorage.setItem(LAB_DASHBOARDS_STORAGE_KEY, JSON.stringify({
      version: 1,
      dashboards: labDashboards
    }));
    localStorage.setItem(LAB_ACTIVE_DASHBOARD_KEY, activeLabDashboardId);
    const activeDashboard = getActiveLabDashboard();
    if (activeDashboard) {
      labUndoSnapshots.set(activeDashboard.id, JSON.stringify(activeDashboard));
    }
    hasUnsavedLabChanges = false;
    updateLabSaveControls('Progres tersimpan di browser ini');
  } catch (error) {
    console.error('Gagal menyimpan konfigurasi Network Lab.', error);
    updateLabSaveControls('Gagal menyimpan progres', true);
    return;
  }
  if (typeof queueSharedLabStateSave === 'function') queueSharedLabStateSave();
}

function renderLabDashboardOptions() {
  labDashboardSelect.replaceChildren();
  labDashboards.forEach((dashboard) => {
    const option = document.createElement('option');
    option.value = dashboard.id;
    option.textContent = dashboard.name;
    labDashboardSelect.appendChild(option);
  });
  labDashboardSelect.value = activeLabDashboardId;
  document.getElementById('lab-delete-dashboard').disabled = labDashboards.length <= 1;
}

function loadLabDashboard(dashboard) {
  labCanvas.querySelectorAll('.lab-device').forEach((device) => device.remove());
  labCableLayer.replaceChildren();
  labViewport.scrollLeft = 0;
  labViewport.scrollTop = 0;
  labDeviceCount = 0;
  applyLabCanvasDimensions(
    Number(dashboard.canvasWidth) || DEFAULT_LAB_CANVAS_WIDTH,
    Number(dashboard.canvasHeight) || DEFAULT_LAB_CANVAS_HEIGHT
  );
  applyLabZoom(Number(dashboard.zoom) || DEFAULT_LAB_ZOOM);

  dashboard.devices.forEach((record) => {
    if (!labDeviceTemplates[record.type] || !/^lab-device-\d+$/.test(record.id)) return;
    const left = Number(record.left);
    const top = Number(record.top);
    createLabDevice(
      record.type,
      Number.isFinite(left) ? left : null,
      Number.isFinite(top) ? top : null,
      record.name,
      record.config && typeof record.config === 'object' ? record.config : {},
      record.id,
      false,
      record.iconScale
    );
  });
  dashboard.cables.forEach((cable) => {
    if (!['RJ45', 'FO1'].includes(cable.type)) return;
    const start = labCanvas.querySelector(`[data-device-id="${cable.start}"]`);
    const end = labCanvas.querySelector(`[data-device-id="${cable.end}"]`);
    if (start && end) {
      const startPort = Number(cable.startPort) || getNextAvailableLabPort(start, cable.type);
      const endPort = Number(cable.endPort) || getNextAvailableLabPort(end, cable.type);
      drawLabCable(
        start,
        end,
        cable.type,
        cable.broken,
        startPort,
        endPort,
        cable.startPortSide,
        cable.endPortSide
      );
    }
  });
  renderLabDashboardOptions();
  captureActiveLabDashboard();
  labUndoSnapshots.set(dashboard.id, JSON.stringify(dashboard));
  if (!labUndoStacks.has(dashboard.id)) labUndoStacks.set(dashboard.id, []);
  requestAnimationFrame(redrawLabCables);
}

function createEmptyLabDashboard(name) {
  return {
    id: createLabDashboardId(),
    name,
    canvasWidth: DEFAULT_LAB_CANVAS_WIDTH,
    canvasHeight: DEFAULT_LAB_CANVAS_HEIGHT,
    zoom: DEFAULT_LAB_ZOOM,
    devices: [],
    cables: []
  };
}

function validateLabBackup(data) {
  if (!data || data.format !== 'smartnoc-network-lab' || data.version !== 1
    || !Array.isArray(data.dashboards) || data.dashboards.length === 0
    || typeof data.activeDashboardId !== 'string') {
    throw new Error('Format backup Network Lab tidak valid.');
  }

  const dashboardIds = new Set();
  data.dashboards.forEach((dashboard) => {
    if (!dashboard || typeof dashboard.id !== 'string' || !dashboard.id
      || typeof dashboard.name !== 'string' || !dashboard.name.trim()
      || !Array.isArray(dashboard.devices) || !Array.isArray(dashboard.cables)
      || (dashboard.canvasWidth !== undefined
        && (!Number.isFinite(Number(dashboard.canvasWidth)) || Number(dashboard.canvasWidth) <= 0))
      || (dashboard.canvasHeight !== undefined
        && (!Number.isFinite(Number(dashboard.canvasHeight)) || Number(dashboard.canvasHeight) <= 0))
      || (dashboard.zoom !== undefined && !Number.isFinite(Number(dashboard.zoom)))) {
      throw new Error('Backup berisi dashboard dengan data tidak lengkap.');
    }
    if (dashboardIds.has(dashboard.id)) {
      throw new Error('Backup berisi ID dashboard yang duplikat.');
    }
    dashboardIds.add(dashboard.id);

    const deviceIds = new Set();
    dashboard.devices.forEach((device) => {
      if (!device || !/^lab-device-\d+$/.test(device.id)
        || !Object.prototype.hasOwnProperty.call(labDeviceTemplates, device.type)
        || !Number.isFinite(Number(device.left)) || Number(device.left) < 0
        || !Number.isFinite(Number(device.top)) || Number(device.top) < 0
        || (device.config !== undefined && (!device.config || typeof device.config !== 'object' || Array.isArray(device.config)))) {
        throw new Error(`Backup berisi perangkat yang tidak valid di dashboard "${dashboard.name}".`);
      }
      if (deviceIds.has(device.id)) {
        throw new Error(`Backup berisi ID perangkat duplikat di dashboard "${dashboard.name}".`);
      }
      deviceIds.add(device.id);
    });

    dashboard.cables.forEach((cable) => {
      if (!cable || !['RJ45', 'FO1'].includes(cable.type)
        || !deviceIds.has(cable.start) || !deviceIds.has(cable.end)) {
        throw new Error(`Backup berisi kabel yang tidak valid di dashboard "${dashboard.name}".`);
      }
    });
  });

  if (!dashboardIds.has(data.activeDashboardId)) {
    throw new Error('Dashboard aktif tidak ditemukan di dalam backup.');
  }
}

document.getElementById('lab-export-backup').addEventListener('click', () => {
  captureActiveLabDashboard();
  const backup = {
    format: 'smartnoc-network-lab',
    version: 1,
    exportedAt: new Date().toISOString(),
    activeDashboardId: activeLabDashboardId,
    dashboards: labDashboards
  };
  const date = new Date().toISOString().slice(0, 10);
  downloadBlob(JSON.stringify(backup, null, 2), `smartnoc-network-lab-${date}.json`, 'application/json');
});

document.getElementById('lab-import-backup').addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const backup = JSON.parse(String(reader.result || ''));
      validateLabBackup(backup);
      if (!window.confirm('Pulihkan backup ini? Semua dashboard Network Lab saat ini akan diganti.')) return;
      labDashboards = JSON.parse(JSON.stringify(backup.dashboards));
      activeLabDashboardId = backup.activeDashboardId;
      loadLabDashboard(getActiveLabDashboard());
      markLabChanged();
      if (!labAutoSaveEnabled) {
        updateLabSaveControls('Backup dimuat; klik Simpan untuk menyimpan perubahan');
      }
    } catch (error) {
      console.error('Gagal memulihkan backup Network Lab.', error);
      alert(`Backup Network Lab gagal dipulihkan: ${error.message}`);
    } finally {
      event.target.value = '';
    }
  };
  reader.onerror = () => {
    alert('File backup Network Lab tidak dapat dibaca.');
    event.target.value = '';
  };
  reader.readAsText(file);
});

document.getElementById('lab-add-dashboard').addEventListener('click', () => {
  const name = window.prompt('Masukkan nama wisata untuk dashboard baru:', 'Wisata Baru');
  if (name === null) return;
  const trimmedName = name.trim();
  if (!trimmedName) {
    alert('Nama dashboard wisata tidak boleh kosong.');
    return;
  }
  captureActiveLabDashboard();
  const dashboard = createEmptyLabDashboard(trimmedName);
  labDashboards.push(dashboard);
  activeLabDashboardId = dashboard.id;
  loadLabDashboard(dashboard);
  markLabChanged();
});

document.getElementById('lab-rename-dashboard').addEventListener('click', () => {
  const dashboard = getActiveLabDashboard();
  if (!dashboard) return;
  const name = window.prompt('Ubah nama dashboard wisata:', dashboard.name);
  if (name === null) return;
  const trimmedName = name.trim();
  if (!trimmedName) {
    alert('Nama dashboard wisata tidak boleh kosong.');
    return;
  }
  dashboard.name = trimmedName;
  renderLabDashboardOptions();
  markLabChanged();
});

document.getElementById('lab-delete-dashboard').addEventListener('click', () => {
  if (labDashboards.length <= 1) {
    alert('Minimal harus ada satu dashboard wisata.');
    return;
  }
  const dashboard = getActiveLabDashboard();
  if (!dashboard || !window.confirm(`Hapus dashboard "${dashboard.name}" beserta semua perangkat dan kabelnya?`)) return;
  const index = labDashboards.findIndex((item) => item.id === dashboard.id);
  captureActiveLabDashboard();
  labDashboards.splice(index, 1);
  const nextDashboard = labDashboards[Math.min(index, labDashboards.length - 1)];
  activeLabDashboardId = nextDashboard.id;
  loadLabDashboard(nextDashboard);
  markLabChanged();
});

labDashboardSelect.addEventListener('change', () => {
  const nextDashboard = labDashboards.find((dashboard) => dashboard.id === labDashboardSelect.value);
  if (!nextDashboard || nextDashboard.id === activeLabDashboardId) return;
  captureActiveLabDashboard();
  activeLabDashboardId = nextDashboard.id;
  loadLabDashboard(nextDashboard);
  try {
    localStorage.setItem(LAB_ACTIVE_DASHBOARD_KEY, activeLabDashboardId);
  } catch (error) {
    console.error('Gagal menyimpan pilihan dashboard wisata.', error);
    updateLabSaveControls('Pilihan dashboard gagal disimpan', true);
    return;
  }
  markLabChanged();
});

document.getElementById('lab-apply-canvas-size').addEventListener('click', () => {
  const requestedWidth = Number(labCanvasWidthInput.value);
  const requestedHeight = Number(labCanvasHeightInput.value);
  if (!Number.isInteger(requestedWidth) || !Number.isInteger(requestedHeight)
    || requestedWidth < 800 || requestedWidth > 20000
    || requestedHeight < 600 || requestedHeight > 20000) {
    alert('Lebar canvas harus 800–20000 px dan tinggi 600–20000 px.');
    return;
  }
  const requiredWidth = [...labCanvas.querySelectorAll('.lab-device')].reduce((max, device) => (
    Math.max(
      max,
      (Number.parseFloat(device.style.left) || 0)
        + Math.max(116, 96 * (Number(device.dataset.iconScale) || 1) + 16)
        + 40
    )
  ), 800);
  const requiredHeight = [...labCanvas.querySelectorAll('.lab-device')].reduce((max, device) => (
    Math.max(
      max,
      (Number.parseFloat(device.style.top) || 0) + device.getBoundingClientRect().height / labZoom + 40
    )
  ), 600);
  applyLabCanvasDimensions(Math.max(requestedWidth, requiredWidth), Math.max(requestedHeight, requiredHeight));
  markLabChanged();
});

function updateLabSaveControls(message = null, isError = false) {
  const saveButton = document.getElementById('lab-save-button');
  const status = document.getElementById('lab-save-status');
  if (!saveButton || !status) return;
  saveButton.disabled = !hasUnsavedLabChanges;
  status.textContent = message || '';
  status.hidden = !message;
  status.classList.toggle('error', isError);
}

function markLabChanged() {
  const dashboard = getActiveLabDashboard();
  if (dashboard) {
    captureActiveLabDashboard();
    const snapshot = JSON.stringify(dashboard);
    const previousSnapshot = labUndoSnapshots.get(dashboard.id);
    if (previousSnapshot !== undefined && previousSnapshot !== snapshot) {
      const history = labUndoStacks.get(dashboard.id) || [];
      history.push(previousSnapshot);
      if (history.length > 100) history.shift();
      labUndoStacks.set(dashboard.id, history);
    }
    labUndoSnapshots.set(dashboard.id, snapshot);
  }
  hasUnsavedLabChanges = true;
  if (labAutoSaveEnabled) {
    saveLabState();
    return;
  }
  updateLabSaveControls();
}

function undoLabChange() {
  const dashboard = getActiveLabDashboard();
  const history = dashboard ? labUndoStacks.get(dashboard.id) : null;
  if (!dashboard || !history || !history.length) return false;

  const previousSnapshot = history.pop();
  const restoredDashboard = JSON.parse(previousSnapshot);
  const dashboardIndex = labDashboards.findIndex((item) => item.id === dashboard.id);
  if (dashboardIndex < 0) return false;
  labDashboards[dashboardIndex] = restoredDashboard;
  loadLabDashboard(restoredDashboard);
  hasUnsavedLabChanges = true;
  if (labAutoSaveEnabled) {
    saveLabState();
  } else {
    updateLabSaveControls('Perubahan terakhir dibatalkan');
  }
  return true;
}

window.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.key.toLowerCase() !== 'z') return;
  if (document.getElementById('network-lab').classList.contains('hidden')) return;
  if (labDeviceDialog.open || labPortSelectDialog.open) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
  event.preventDefault();
  undoLabChange();
});

window.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey
    || document.getElementById('network-lab').classList.contains('hidden')) return;
  const key = event.key.toLowerCase();
  const target = event.target instanceof Element ? event.target : null;
  if (key === 'c' && labDeviceDialog.open && editingLabDevice) {
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
    event.preventDefault();
    copyLabDevice(editingLabDevice);
    return;
  }
  if (key !== 'v' || !labDeviceClipboard || labDeviceDialog.open || labPortSelectDialog.open
    || target?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
  event.preventDefault();
  pasteLabDevice();
});

function getLabDeviceDisplayName(type, config, fallbackName) {
  const template = labDeviceTemplates[type];
  const hasDeviceSubtype = ['SWITCH_HUB', 'FO_CONVERTER', 'CONVERTER_3_PORT'].includes(type);
  const model = hasDeviceSubtype ? config.deviceSubtype : config.model;
  if (model) return `${template.name} ${model}`;
  if (hasDeviceSubtype) return template.name;
  return fallbackName || template.name;
}

function updateLabDeviceDisplay(device) {
  const config = device.labConfig || {};
  const type = device.dataset.deviceType;
  const displayName = getLabDeviceDisplayName(type, config, device.dataset.customName);
  device.querySelector('.lab-device-name').textContent = displayName;
  const details = [`Lokasi: ${config.location || '-'}`];
  if (!hidesLabDeviceIp(type)) {
    const ipLabel = config.ipMode === 'DHCP' ? 'DHCP' : config.ipAddress || '-';
    details.push(`IP: ${ipLabel}`);
  }
  const info = device.querySelector('.lab-device-info');
  info.textContent = details.join('\n');
  info.title = details.join(' · ');
  device.dataset.customName = displayName;
}

function createLabDevice(type, left = null, top = null, customName = null, config = {}, id = null, save = true, iconScale = 1) {
  const template = labDeviceTemplates[type] || labDeviceTemplates.PC;
  const nextId = id || `lab-device-${labDeviceCount + 1}`;
  const idNumber = Number(nextId.replace(/^lab-device-/, ''));
  if (Number.isFinite(idNumber)) labDeviceCount = Math.max(labDeviceCount, idNumber);
  else labDeviceCount += 1;
  const device = document.createElement('div');
  device.className = 'lab-device';
  device.dataset.deviceId = nextId;
  device.dataset.iconScale = String(Math.max(0.5, Math.min(2.5, Number(iconScale) || 1)));
  device.dataset.deviceType = type;
  const newDeviceIndex = Math.max(0, labDeviceCount - 6);
  const deviceLeft = left ?? (labViewport.scrollLeft + 60 + (newDeviceIndex % 10) * 210);
  const deviceTop = top ?? (Math.max(340, labViewport.scrollTop + 40) + Math.floor(newDeviceIndex / 10) * 160);
  device.style.left = `${deviceLeft}px`;
  device.style.top = `${deviceTop}px`;
  const boardWidth = Number.parseFloat(labCanvas.style.width) || 2400;
  const boardHeight = Number.parseFloat(labCanvas.style.height) || 1800;
  applyLabCanvasDimensions(
    Math.max(boardWidth, deviceLeft + 240),
    Math.max(boardHeight, deviceTop + 220)
  );
  device.labConfig = {
    model: '',
    ipAddress: '',
    ipMode: 'Static',
    routerMode: 'Router',
    location: '',
    ssid: '',
    password: '',
    deviceSubtype: '',
    converterSide: 'A',
    portCount: type === 'SWITCH_HUB' ? 8
      : type === 'FO_CONVERTER' ? 1
        : type === 'CONVERTER_3_PORT' ? 3 : 0,
    portDirections: [],
    ...config
  };
  const displayName = getLabDeviceDisplayName(type, device.labConfig, customName);
  device.dataset.customName = displayName;
  const deviceIcon = template.image
    ? `<img class="lab-device-image" src="${template.image}" alt="${escapeHtml(displayName)}" />`
    : template.icon;
  device.innerHTML = `
    <div class="lab-device-icon">
      <span class="lab-device-art">${deviceIcon}</span>
      <button type="button" class="lab-device-resize" aria-label="Ubah ukuran ${escapeHtml(displayName)}" title="Tarik untuk mengubah ukuran">↘</button>
    </div>
    <div class="lab-device-name">${escapeHtml(displayName)}</div>
    <div class="lab-device-info"></div>
  `;
  setLabDeviceCssScale(device, Number(device.dataset.iconScale));
  const resizeHandle = device.querySelector('.lab-device-resize');
  resizeHandle.addEventListener('pointerdown', startLabDeviceResize);
  resizeHandle.addEventListener('keydown', resizeLabDeviceWithKeyboard);
  resizeHandle.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  updateLabDeviceDisplay(device);
  device.addEventListener('pointerdown', startLabDeviceDrag);
  device.addEventListener('click', selectLabDevice);
  labCanvas.appendChild(device);
  if (save) markLabChanged();
  return device;
}

function copyLabDevice(device) {
  if (!device) return;
  labDeviceClipboard = {
    type: device.dataset.deviceType,
    name: device.dataset.customName,
    iconScale: Number(device.dataset.iconScale) || 1,
    left: Number.parseFloat(device.style.left) || 0,
    top: Number.parseFloat(device.style.top) || 0,
    config: JSON.parse(JSON.stringify(device.labConfig || {}))
  };
  labPasteCount = 0;
  document.getElementById('lab-paste-device').disabled = false;
  updateLabSaveControls('Perangkat disalin; gunakan Tempel atau Ctrl+V');
}

function pasteLabDevice() {
  if (!labDeviceClipboard || !getActiveLabDashboard()) return;
  labPasteCount += 1;
  const offset = labPasteCount * 40;
  createLabDevice(
    labDeviceClipboard.type,
    labDeviceClipboard.left + offset,
    labDeviceClipboard.top + offset,
    labDeviceClipboard.name,
    JSON.parse(JSON.stringify(labDeviceClipboard.config)),
    null,
    true,
    labDeviceClipboard.iconScale
  );
  updateLabSaveControls(labAutoSaveEnabled
    ? 'Perangkat ditempel dan tersimpan'
    : 'Perangkat ditempel; klik Simpan');
}

function renderLabPortMappings(count, mappings = [], deviceType = '', defaultSide = 'A') {
  const container = document.getElementById('lab-port-mappings');
  const portCount = Math.max(1, Math.min(64, Number.parseInt(count, 10) || 1));
  container.replaceChildren();

  for (let index = 0; index < portCount; index += 1) {
    const portNumber = index + 1;
    const mapping = mappings.find((item) => Number(item.port) === portNumber);
    const row = document.createElement('label');
    const isConverter = isLabConverterType(deviceType);
    row.className = `lab-port-mapping-row${isConverter ? ' lab-port-mapping-converter' : ''}`;
    const label = document.createElement('span');
    label.textContent = isConverter ? `Port ${portNumber} · FO + LAN` : `Port ${portNumber}`;
    if (isConverter) {
      const side = document.createElement('select');
      side.name = 'portSide';
      side.className = 'lab-port-side';
      side.setAttribute('aria-label', `Sisi A/B untuk port ${portNumber}`);
      side.add(new Option('A', 'A'));
      side.add(new Option('B', 'B'));
      side.value = mapping?.side || defaultSide;
      row.append(label, side);
    } else {
      row.appendChild(label);
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.name = 'portDirection';
    input.className = 'lab-port-direction';
    input.placeholder = 'Arah / perangkat tujuan';
    input.value = mapping?.destination || '';
    row.appendChild(input);
    container.appendChild(row);
  }
}

function openLabDeviceDialog(type, device = null) {
  pendingLabDeviceType = type;
  editingLabDevice = device;
  const title = document.getElementById('lab-device-dialog-title');
  const isSwitchOrConverter = ['SWITCH_HUB', 'FO_CONVERTER', 'CONVERTER_3_PORT'].includes(type);
  const isConverter = isLabConverterType(type);
  document.getElementById('lab-general-device-config').classList.toggle('hidden', isSwitchOrConverter);
  document.getElementById('lab-network-device-config').classList.toggle('hidden', !isSwitchOrConverter);
  document.getElementById('lab-converter-port-hint').classList.toggle('hidden', !isConverter);
  document.getElementById('lab-ip-address-field').hidden = hidesLabDeviceIp(type);
  document.getElementById('lab-location-field').classList.toggle('lab-field-full', hidesLabDeviceIp(type));
  document.getElementById('lab-device-type-label').textContent =
    isConverter ? 'Tipe converter' : 'Tipe switch';
  document.getElementById('lab-device-dialog-description').textContent = isSwitchOrConverter
    ? type === 'FO_CONVERTER'
      ? 'Atur jumlah port, konektor FO/LAN, dan sisi A/B untuk setiap port.'
      : type === 'CONVERTER_3_PORT'
        ? 'Atur jumlah port, konektor FO/LAN, dan sisi A/B untuk setiap port.'
        : 'Atur jenis switch, jumlah port, dan tujuan koneksi setiap port.'
    : 'Konfigurasi dan password Wi-Fi disimpan pada browser ini.';
  const portCountField = labDeviceForm.elements.namedItem('portCount');
  portCountField.required = isSwitchOrConverter;
  portCountField.disabled = !isSwitchOrConverter;
  const deviceSubtypeField = labDeviceForm.elements.namedItem('deviceSubtype');
  const showDeviceSubtype = isSwitchOrConverter && type !== 'CONVERTER_3_PORT';
  document.getElementById('lab-device-subtype-field').hidden = !showDeviceSubtype;
  deviceSubtypeField.required = showDeviceSubtype;
  deviceSubtypeField.disabled = !showDeviceSubtype;
  document.getElementById('lab-delete-device').classList.toggle('hidden', !device);
  document.getElementById('lab-copy-device').classList.toggle('hidden', !device);
  title.textContent = device ? 'Edit konfigurasi perangkat' : `Tambah ${labDeviceTemplates[type].name}`;
  labDeviceForm.reset();
  const config = device?.labConfig || {};
  Object.entries(config).forEach(([key, value]) => {
    const field = labDeviceForm.elements.namedItem(key);
    if (field && !Array.isArray(value) && !(key === 'ipAddress' && hidesLabDeviceIp(type))) {
      field.value = value;
    }
  });
  if (isSwitchOrConverter) {
    const defaultPortCount = type === 'SWITCH_HUB' ? 8 : type === 'CONVERTER_3_PORT' ? 3 : 1;
    portCountField.value = String(config.portCount || defaultPortCount);
    renderLabPortMappings(
      portCountField.value,
      config.portDirections || [],
      type,
      config.converterSide || 'A'
    );
    (showDeviceSubtype ? deviceSubtypeField : portCountField).focus();
  } else {
    labDeviceForm.elements.namedItem('model').focus();
  }
  labDeviceDialog.showModal();
}

function closeLabDeviceDialog() {
  labDeviceDialog.close();
  pendingLabDeviceType = null;
  editingLabDevice = null;
}

document.getElementById('lab-delete-device').addEventListener('click', () => {
  if (!editingLabDevice) return;
  const deviceId = editingLabDevice.dataset.deviceId;
  const deviceName = editingLabDevice.dataset.customName;
  if (!window.confirm(`Hapus perangkat "${deviceName}" dan semua kabel yang terhubung?`)) return;

  labCableLayer.querySelectorAll('line').forEach((line) => {
    if (line.dataset.start === deviceId || line.dataset.end === deviceId) line.parentElement.remove();
  });
  editingLabDevice.remove();
  closeLabDeviceDialog();
  redrawLabCables();
  markLabChanged();
});

labDeviceForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!pendingLabDeviceType) return;

  const formData = new FormData(labDeviceForm);
  const isSwitchOrConverter = ['SWITCH_HUB', 'FO_CONVERTER', 'CONVERTER_3_PORT'].includes(pendingLabDeviceType);
  const config = isSwitchOrConverter
    ? {
        deviceSubtype: String(formData.get('deviceSubtype') || '').trim(),
        location: String(formData.get('location') || '').trim(),
        portCount: Number.parseInt(String(formData.get('portCount') || '0'), 10),
        portDirections: formData.getAll('portDirection').map((destination, index) => ({
          port: index + 1,
          destination: String(destination).trim(),
          ...(isLabConverterType(pendingLabDeviceType)
            ? { side: String(formData.getAll('portSide')[index] || 'A') }
            : {})
        }))
      }
    : {
        model: String(formData.get('model') || '').trim(),
        ipAddress: String(formData.get('ipAddress') || '').trim(),
        ipMode: String(formData.get('ipMode') || 'Static'),
        routerMode: String(formData.get('routerMode') || 'Router'),
        location: String(formData.get('location') || '').trim(),
        ssid: String(formData.get('ssid') || '').trim(),
        password: String(formData.get('password') || '')
      };

  if (editingLabDevice) {
    editingLabDevice.labConfig = config;
    updateLabDeviceDisplay(editingLabDevice);
    markLabChanged();
  } else {
    const template = labDeviceTemplates[pendingLabDeviceType];
    const displayName = config.model ? `${template.name} ${config.model}` : template.name;
    createLabDevice(pendingLabDeviceType, null, null, displayName, config);
  }
  closeLabDeviceDialog();
});

document.getElementById('lab-device-dialog-close').addEventListener('click', closeLabDeviceDialog);
document.getElementById('lab-device-dialog-cancel').addEventListener('click', closeLabDeviceDialog);
labDeviceForm.elements.namedItem('portCount').addEventListener('input', (event) => {
  const mappings = [...labDeviceForm.querySelectorAll('.lab-port-direction')].map((input, index) => ({
    port: index + 1,
    destination: input.value,
    side: labDeviceForm.querySelectorAll('.lab-port-side')[index]?.value
  }));
  renderLabPortMappings(
    event.currentTarget.value,
    mappings,
    pendingLabDeviceType,
    editingLabDevice?.labConfig?.converterSide || 'A'
  );
});

function startLabDeviceDrag(event) {
  if (event.target.closest('button')) return;
  const device = event.currentTarget;
  const movingDevices = device.classList.contains('selected')
    ? [...labCanvas.querySelectorAll('.lab-device.selected')]
    : [device];
  const initialPositions = movingDevices.map((item) => {
    const bounds = item.getBoundingClientRect();
    const left = Number.parseFloat(item.style.left) || 0;
    const top = Number.parseFloat(item.style.top) || 0;
    return {
      device: item,
      left,
      top,
      right: left + bounds.width / labZoom,
      bottom: top + bounds.height / labZoom
    };
  });
  const minLeft = Math.min(...initialPositions.map((item) => item.left));
  const minTop = Math.min(...initialPositions.map((item) => item.top));
  const maxRight = Math.max(...initialPositions.map((item) => item.right));
  const maxBottom = Math.max(...initialPositions.map((item) => item.bottom));
  const startX = event.clientX;
  const startY = event.clientY;
  device.setPointerCapture(event.pointerId);

  const move = (moveEvent) => {
    const boardWidth = Number.parseFloat(labCanvas.style.width) || DEFAULT_LAB_CANVAS_WIDTH;
    const boardHeight = Number.parseFloat(labCanvas.style.height) || DEFAULT_LAB_CANVAS_HEIGHT;
    const deltaX = (moveEvent.clientX - startX) / labZoom;
    const deltaY = (moveEvent.clientY - startY) / labZoom;
    const boundedDeltaX = Math.max(-minLeft, Math.min(boardWidth - maxRight, deltaX));
    const boundedDeltaY = Math.max(-minTop, Math.min(boardHeight - maxBottom, deltaY));
    initialPositions.forEach((item) => {
      item.device.dataset.dragged = 'true';
      item.device.style.left = `${item.left + boundedDeltaX}px`;
      item.device.style.top = `${item.top + boundedDeltaY}px`;
    });
    scheduleLabCableRedraw();
  };

  const stop = () => {
    device.removeEventListener('pointermove', move);
    device.removeEventListener('pointerup', stop);
    device.removeEventListener('pointercancel', stop);
    if (device.dataset.dragged) {
      markLabChanged();
      initialPositions.forEach((item) => {
        setTimeout(() => delete item.device.dataset.dragged, 0);
      });
    }
  };

  device.addEventListener('pointermove', move);
  device.addEventListener('pointerup', stop);
  device.addEventListener('pointercancel', stop);
}

function setLabDeviceScale(device, requestedScale) {
  const scale = Math.max(0.5, Math.min(2.5, requestedScale));
  device.dataset.iconScale = String(scale);
  setLabDeviceCssScale(device, scale);
  const left = Number.parseFloat(device.style.left) || 0;
  const top = Number.parseFloat(device.style.top) || 0;
  const width = Number.parseFloat(labCanvas.style.width) || DEFAULT_LAB_CANVAS_WIDTH;
  const height = Number.parseFloat(labCanvas.style.height) || DEFAULT_LAB_CANVAS_HEIGHT;
  applyLabCanvasDimensions(
    Math.max(width, left + 116 * scale + 40),
    Math.max(height, top + 88 * scale + 60)
  );
  scheduleLabCableRedraw();
}

function setLabDeviceCssScale(device, scale) {
  device.style.setProperty('--lab-device-scale', String(scale));
  device.style.setProperty('--lab-device-width', `${96 * scale}px`);
  device.style.setProperty('--lab-device-height', `${68 * scale}px`);
  device.style.setProperty('--lab-device-font-size', `${44 * scale}px`);
}

function resizeLabDeviceWithKeyboard(event) {
  const scaleDelta = {
    ArrowDown: 0.1,
    ArrowRight: 0.1,
    ArrowLeft: -0.1,
    ArrowUp: -0.1
  }[event.key];
  if (!scaleDelta) return;
  event.preventDefault();
  const device = event.currentTarget.closest('.lab-device');
  setLabDeviceScale(device, (Number(device.dataset.iconScale) || 1) + scaleDelta);
  markLabChanged();
}

function startLabDeviceResize(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();

  const handle = event.currentTarget;
  const device = handle.closest('.lab-device');
  const initialScale = Number(device.dataset.iconScale) || 1;
  const startX = event.clientX;
  const startY = event.clientY;
  let resized = false;
  handle.setPointerCapture(event.pointerId);

  const move = (moveEvent) => {
    const delta = (moveEvent.clientX - startX + moveEvent.clientY - startY) / (2 * labZoom);
    setLabDeviceScale(device, initialScale + delta / 96);
    resized = true;
  };

  const stop = () => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', stop);
    handle.removeEventListener('pointercancel', stop);
    if (resized) markLabChanged();
  };

  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', stop);
  handle.addEventListener('pointercancel', stop);
}

async function selectLabDevice(event) {
  const device = event.currentTarget;
  if (device.dataset.dragged || labCableStatusMode) return;
  if (!document.body.classList.contains('lab-cable-mode')) {
    openLabDeviceDialog(device.dataset.deviceType, device);
    return;
  }

  if (!labCableStartId) {
    const portSelection = await chooseLabDevicePort(device, labCableType);
    if (isLabPortManagedDevice(device) && portSelection === null) return;
    document.querySelectorAll('.lab-device.selected').forEach((item) => item.classList.remove('selected'));
    device.classList.add('selected');
    labCableStartId = device.dataset.deviceId;
    labCableStartPort = portSelection?.port ?? null;
    labCableStartSide = portSelection?.side ?? null;
    const cableButton = document.getElementById('lab-add-cable');
    cableButton.textContent = 'Pilih hilir';
    cableButton.title = labCableType === 'FO1'
      ? 'Fiber: pilih perangkat hilir'
      : 'RJ45: pilih perangkat hilir';
    return;
  }

  if (labCableStartId === device.dataset.deviceId) return;
  const start = labCanvas.querySelector(`[data-device-id="${labCableStartId}"]`);
  const endSelection = await chooseLabDevicePort(device, labCableType);
  if (isLabPortManagedDevice(device) && endSelection === null) return;
  const endPort = endSelection?.port ?? null;
  const endSide = endSelection?.side ?? null;
  if (start) {
    drawLabCable(
      start,
      device,
      labCableType,
      false,
      labCableStartPort,
      endPort,
      labCableStartSide,
      endSide
    );
    setLabConverterPortSide(start, labCableStartPort, labCableStartSide);
    setLabConverterPortSide(device, endPort, endSide);
  }
  labCableStartId = null;
  labCableStartPort = null;
  labCableStartSide = null;
  document.body.classList.remove('lab-cable-mode');
  document.querySelectorAll('.lab-device.selected').forEach((item) => item.classList.remove('selected'));
  document.getElementById('lab-add-cable').textContent = '+ Kabel';
  document.getElementById('lab-add-cable').title = 'Tambah kabel';
  markLabChanged();
}

function getLabDeviceCenter(device) {
  const bounds = device.getBoundingClientRect();
  return {
    x: (Number.parseFloat(device.style.left) || 0) + bounds.width / labZoom / 2,
    y: (Number.parseFloat(device.style.top) || 0) + bounds.height / labZoom / 2
  };
}

function isLabPortManagedDevice(device) {
  return ['SW', 'SWITCH_HUB', 'FO_CONVERTER', 'CONVERTER_3_PORT']
    .includes(device.dataset.deviceType);
}

function getLabDevicePortCount(device) {
  const defaultCount = ['SW', 'SWITCH_HUB'].includes(device.dataset.deviceType)
    ? 8
    : device.dataset.deviceType === 'FO_CONVERTER' ? 1
      : device.dataset.deviceType === 'CONVERTER_3_PORT' ? 3 : 2;
  return Math.max(1, Math.min(64, Number.parseInt(device.labConfig?.portCount, 10) || defaultCount));
}

function getLabDevicePortPosition(device, portNumber, cableType = null) {
  if (!portNumber || !isLabPortManagedDevice(device)) return getLabDeviceCenter(device);
  const scale = Number(device.dataset.iconScale) || 1;
  const iconWidth = 96 * scale;
  const portCount = getLabDevicePortCount(device);
  const left = Number.parseFloat(device.style.left) || 0;
  const top = Number.parseFloat(device.style.top) || 0;
  const converterOffset = isLabConverterType(device.dataset.deviceType)
    ? (cableType === 'FO1' ? -6 : 6) * scale
    : 0;
  return {
    x: left + 58 - iconWidth / 2 + iconWidth * portNumber / (portCount + 1) + converterOffset,
    y: top + 9 + 68 * scale
  };
}

function isLabPortInUse(device, portNumber, cableType) {
  const deviceId = device.dataset.deviceId;
  return [...labCableLayer.querySelectorAll('line')].some((line) => (
    (line.dataset.start === deviceId && Number(line.dataset.startPort) === portNumber)
    || (line.dataset.end === deviceId && Number(line.dataset.endPort) === portNumber)
  ) && (!isLabConverterType(device.dataset.deviceType) || line.dataset.cableType === cableType));
}

function getNextAvailableLabPort(device, cableType = null) {
  if (!isLabPortManagedDevice(device)) return null;
  for (let portNumber = 1; portNumber <= getLabDevicePortCount(device); portNumber += 1) {
    if (!isLabPortInUse(device, portNumber, cableType)) return portNumber;
  }
  return null;
}

function getLabConverterPortSide(device, portNumber) {
  const mapping = device.labConfig?.portDirections?.find((item) => Number(item.port) === portNumber);
  return mapping?.side || device.labConfig?.converterSide || 'A';
}

function setLabConverterPortSide(device, portNumber, side) {
  if (!device || !isLabConverterType(device.dataset.deviceType) || !portNumber || !['A', 'B'].includes(side)) return;
  const config = device.labConfig || {};
  const portDirections = Array.isArray(config.portDirections) ? [...config.portDirections] : [];
  const mapping = portDirections.find((item) => Number(item.port) === portNumber);
  if (mapping) {
    mapping.side = side;
  } else {
    portDirections.push({ port: portNumber, destination: '', side });
  }
  device.labConfig = { ...config, portDirections };
  updateLabDeviceDisplay(device);
}

function updateLabPortSideSelection() {
  const device = labCanvas.querySelector(`[data-device-id="${labPortSelect.dataset.deviceId}"]`);
  if (!device || !isLabConverterType(device.dataset.deviceType)) return;
  labPortSelectSide.value = getLabConverterPortSide(device, Number(labPortSelect.value));
}

labPortSelect.addEventListener('change', updateLabPortSideSelection);

function chooseLabDevicePort(device, cableType) {
  if (!isLabPortManagedDevice(device)) return Promise.resolve(null);
  const portCount = getLabDevicePortCount(device);
  const directions = Array.isArray(device.labConfig?.portDirections)
    ? device.labConfig.portDirections
    : [];
  labPortSelect.replaceChildren();
  const firstAvailablePort = getNextAvailableLabPort(device, cableType);
  const isConverter = isLabConverterType(device.dataset.deviceType);
  const connectorType = isConverter
    ? cableType === 'FO1' ? 'FO' : 'LAN'
    : '';
  labPortSelectSideField.classList.toggle('hidden', !isConverter);
  labPortSelect.dataset.deviceId = device.dataset.deviceId;

  for (let portNumber = 1; portNumber <= portCount; portNumber += 1) {
    const option = document.createElement('option');
    const direction = String(
      directions.find((mapping) => Number(mapping.port) === portNumber)?.destination || ''
    ).trim();
    const isUsed = isLabPortInUse(device, portNumber, cableType);
    option.value = String(portNumber);
    const side = isConverter ? ` — ${getLabConverterPortSide(device, portNumber)}` : '';
    option.textContent =
      `Port ${portNumber}${connectorType ? ` ${connectorType}` : ''}${side}${direction ? ` · ${direction}` : ''}${isUsed ? ' (dipakai)' : ''}`;
    option.disabled = isUsed;
    labPortSelect.appendChild(option);
  }

  if (firstAvailablePort === null) {
    alert(`Semua port${connectorType ? ` ${connectorType}` : ''} pada ${device.dataset.customName} sudah digunakan.`);
    return Promise.resolve(null);
  }

  labPortSelect.value = String(firstAvailablePort);
  updateLabPortSideSelection();
  document.getElementById('lab-port-select-title').textContent =
    `Pilih port — ${device.dataset.customName}`;
  document.querySelector('#lab-port-select-dialog .lab-dialog-header p').textContent = isConverter
    ? 'Pilih konektor kabel dan sisi pasangan converter untuk port ini.'
    : 'Pilih port yang akan dipakai untuk kabel ini.';

  return new Promise((resolve) => {
    labPortSelectDialog.returnValue = '';
    labPortSelectDialog.addEventListener('close', () => {
      resolve(labPortSelectDialog.returnValue === 'select'
        ? {
            port: Number(labPortSelect.value),
            side: isConverter ? labPortSelectSide.value : null
          }
        : null);
    }, { once: true });
    labPortSelectDialog.showModal();
  });
}

function getLabPortLabel(device, portNumber, cableType, side) {
  if (!isLabConverterType(device.dataset.deviceType)) return `P${portNumber}`;
  const connectorType = cableType === 'FO1' ? 'FO' : 'LAN';
  const resolvedSide = side || (
    isLabConverterType(device.dataset.deviceType)
      ? getLabConverterPortSide(device, portNumber)
      : ''
  );
  const port = getLabDevicePortCount(device) > 1 ? ` P${portNumber}` : '';
  return `${connectorType}${port}${resolvedSide ? `-${resolvedSide}` : ''}`;
}

function getLabPortDescription(device, portNumber, cableType, side) {
  const connectorType = isLabConverterType(device.dataset.deviceType)
    ? cableType === 'FO1' ? ' FO' : ' LAN'
    : '';
  const resolvedSide = side || (
    isLabConverterType(device.dataset.deviceType)
      ? getLabConverterPortSide(device, portNumber)
      : ''
  );
  return `Port ${portNumber}${connectorType}${resolvedSide ? ` (${resolvedSide})` : ''}`;
}

function updateLabCableAppearance(line) {
  const isBroken = line.dataset.broken === 'true';
  const isOutage = isBroken || line.dataset.outage === 'true';
  const cableType = line.dataset.cableType;
  line.setAttribute('stroke', isOutage ? '#ef4444' : cableType === 'FO1' ? '#f97316' : '#2563eb');
  line.setAttribute('stroke-width', isBroken ? '5' : isOutage ? '4' : cableType === 'FO1' ? '3' : '4');
  line.setAttribute('stroke-dasharray', isBroken ? '10 7' : 'none');
  const status = isBroken ? 'putus' : isOutage ? 'jalur terdampak' : 'terhubung';
  const start = labCanvas.querySelector(`[data-device-id="${line.dataset.start}"]`);
  const end = labCanvas.querySelector(`[data-device-id="${line.dataset.end}"]`);
  const ports = [
    line.dataset.startPort && start
      ? `hulu ${getLabPortDescription(start, Number(line.dataset.startPort), cableType, line.dataset.startPortSide)}`
      : '',
    line.dataset.endPort && end
      ? `hilir ${getLabPortDescription(end, Number(line.dataset.endPort), cableType, line.dataset.endPortSide)}`
      : ''
  ].filter(Boolean);
  line.setAttribute(
    'aria-label',
    `${cableType === 'FO1' ? 'Fiber Optic 1 Core' : 'Kabel LAN RJ45'}: ${status}${ports.length ? ` (${ports.join(' → ')})` : ''}`
  );
}

let labCableStatusMode = false;

function setLabCableStatusMode(isEnabled) {
  labCableStatusMode = isEnabled;
  document.body.classList.toggle('lab-cable-status-mode', isEnabled);
  const button = document.getElementById('lab-toggle-cable-status');
  button.classList.toggle('lab-btn-active', isEnabled);
  button.setAttribute('aria-pressed', String(isEnabled));
  const actionLabels = {
    connected: 'Terhubung',
    broken: 'Putus',
    delete: 'Hapus kabel'
  };
  const selectedAction = actionLabels[labCableStatusSelect.value] || 'Terhubung';
  button.textContent = isEnabled ? `Pilih: ${selectedAction}` : 'Pilih kabel';
  button.title = isEnabled
    ? `Klik kabel untuk ${selectedAction.toLowerCase()}`
    : 'Pilih aksi, lalu klik tombol ini dan kabel yang ingin diubah';
}

function drawLabCable(
  start,
  end,
  cableType = 'RJ45',
  broken = false,
  startPort = null,
  endPort = null,
  startPortSide = null,
  endPortSide = null
) {
  const cableGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  line.setAttribute('data-start', start.dataset.deviceId);
  line.setAttribute('data-end', end.dataset.deviceId);
  line.setAttribute('data-cable-type', cableType);
  line.dataset.startPort = startPort ? String(startPort) : '';
  line.dataset.endPort = endPort ? String(endPort) : '';
  line.dataset.startPortSide = startPortSide || '';
  line.dataset.endPortSide = endPortSide || '';
  line.dataset.broken = String(broken);
  line.setAttribute('stroke-linecap', 'round');
  updateLabCableAppearance(line);
  cableGroup.appendChild(line);

  if (startPort) {
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.classList.add('lab-cable-port-label', 'lab-cable-start-port');
    label.dataset.portNumber = String(startPort);
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('dominant-baseline', 'central');
    label.setAttribute('pointer-events', 'none');
    label.textContent = getLabPortLabel(start, startPort, cableType, startPortSide);
    cableGroup.appendChild(label);
  }
  if (endPort) {
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.classList.add('lab-cable-port-label', 'lab-cable-end-port');
    label.dataset.portNumber = String(endPort);
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('dominant-baseline', 'central');
    label.setAttribute('pointer-events', 'none');
    label.textContent = getLabPortLabel(end, endPort, cableType, endPortSide);
    cableGroup.appendChild(label);
  }

  line.addEventListener('click', (event) => {
    if (!labCableStatusMode) return;
    event.preventDefault();
    event.stopPropagation();
    if (labCableStatusSelect.value === 'delete') {
      if (!window.confirm('Hapus kabel ini?')) return;
      cableGroup.remove();
      updateLabDeviceConnectionStates();
      markLabChanged();
      return;
    }

    const shouldBeBroken = labCableStatusSelect.value === 'broken';
    if ((line.dataset.broken === 'true') === shouldBeBroken) return;
    line.dataset.broken = String(shouldBeBroken);
    updateLabDeviceConnectionStates();
    markLabChanged();
  });
  labCableLayer.appendChild(cableGroup);
  redrawLabCables();
}

function positionLabCablePortLabel(label, device, endpoint, towardPoint) {
  const deltaX = towardPoint.x - endpoint.x;
  const deltaY = towardPoint.y - endpoint.y;
  const length = Math.hypot(deltaX, deltaY) || 1;
  const directionX = deltaX / length;
  const directionY = deltaY / length;
  const center = getLabDeviceCenter(device);
  const bounds = device.getBoundingClientRect();
  const halfWidth = bounds.width / labZoom / 2;
  const halfHeight = bounds.height / labZoom / 2;
  const edgeDistances = [];

  if (directionX > 0) edgeDistances.push((center.x + halfWidth - endpoint.x) / directionX);
  if (directionX < 0) edgeDistances.push((center.x - halfWidth - endpoint.x) / directionX);
  if (directionY > 0) edgeDistances.push((center.y + halfHeight - endpoint.y) / directionY);
  if (directionY < 0) edgeDistances.push((center.y - halfHeight - endpoint.y) / directionY);

  const distanceToDeviceEdge = Math.min(...edgeDistances.filter((distance) => distance >= 0));
  const distance = (Number.isFinite(distanceToDeviceEdge) ? distanceToDeviceEdge : 0) + 8 / labZoom;
  const portCount = getLabDevicePortCount(device);
  const portNumber = Number(label.dataset.portNumber);
  const portStep = Math.min(12, 84 / Math.max(1, portCount - 1));
  const verticalStagger = isLabConverterType(device.dataset.deviceType)
    ? (label.classList.contains('lab-cable-start-port') ? 12 : -12) / labZoom
    : (portNumber - (portCount + 1) / 2) * portStep / labZoom;
  const normalOffset = isLabConverterType(device.dataset.deviceType)
    ? (label.textContent.startsWith('FO') ? -18 : 18) / labZoom
    : (label.classList.contains('lab-cable-start-port') ? -4 : 4) / labZoom;

  label.setAttribute('x', String(endpoint.x + directionX * distance - directionY * normalOffset));
  label.setAttribute('y', String(endpoint.y + directionY * distance + directionX * normalOffset + verticalStagger));
  label.setAttribute('font-size', String(9 / labZoom));
  label.setAttribute('stroke-width', String(2.5 / labZoom));
}

function redrawLabCables() {
  labCableLayer.querySelectorAll('line').forEach((line) => {
    const start = labCanvas.querySelector(`[data-device-id="${line.dataset.start}"]`);
    const end = labCanvas.querySelector(`[data-device-id="${line.dataset.end}"]`);
    if (!start || !end) return;
    const a = getLabDevicePortPosition(start, Number(line.dataset.startPort), line.dataset.cableType);
    const b = getLabDevicePortPosition(end, Number(line.dataset.endPort), line.dataset.cableType);
    line.setAttribute('x1', a.x);
    line.setAttribute('y1', a.y);
    line.setAttribute('x2', b.x);
    line.setAttribute('y2', b.y);
    const startLabel = line.parentElement.querySelector('.lab-cable-start-port');
    if (startLabel) positionLabCablePortLabel(startLabel, start, a, b);
    const endLabel = line.parentElement.querySelector('.lab-cable-end-port');
    if (endLabel) positionLabCablePortLabel(endLabel, end, b, a);
  });
  updateLabDeviceConnectionStates();
}

function scheduleLabCableRedraw() {
  if (labCableRedrawScheduled) return;
  labCableRedrawScheduled = true;
  requestAnimationFrame(() => {
    labCableRedrawScheduled = false;
    redrawLabCables();
  });
}

function updateLabDeviceConnectionStates() {
  const lines = [...labCableLayer.querySelectorAll('line')];
  const downstreamConnections = new Map();
  lines.forEach((line) => {
    const startId = line.dataset.start;
    const endId = line.dataset.end;
    if (!downstreamConnections.has(startId)) downstreamConnections.set(startId, new Set());
    downstreamConnections.get(startId).add(endId);
  });

  const affectedDeviceIds = new Set();
  lines.filter((line) => line.dataset.broken === 'true').forEach((line) => {
    const pending = [line.dataset.end];
    while (pending.length) {
      const deviceId = pending.pop();
      if (affectedDeviceIds.has(deviceId)) continue;
      affectedDeviceIds.add(deviceId);
      downstreamConnections.get(deviceId)?.forEach((neighborId) => pending.push(neighborId));
    }
  });

  lines.forEach((line) => {
    const isOutage = line.dataset.broken === 'true'
      || (affectedDeviceIds.has(line.dataset.start) && affectedDeviceIds.has(line.dataset.end));
    line.dataset.outage = String(isOutage);
    updateLabCableAppearance(line);
  });
  labCanvas.querySelectorAll('.lab-device').forEach((device) => {
    device.classList.toggle('connection-broken', affectedDeviceIds.has(device.dataset.deviceId));
  });
}

document.getElementById('lab-add-device').addEventListener('click', () => {
  if (labCableStatusMode) setLabCableStatusMode(false);
  labCableMenu.classList.add('hidden');
  labDeviceMenu.classList.toggle('hidden');
});

labDeviceMenu.querySelectorAll('[data-device]').forEach((button) => {
  button.addEventListener('click', () => {
    openLabDeviceDialog(button.dataset.device);
    labDeviceMenu.classList.add('hidden');
  });
});

document.getElementById('lab-add-cable').addEventListener('click', (event) => {
  if (labCableStatusMode) setLabCableStatusMode(false);
  labCableMenu.classList.toggle('hidden');
  labDeviceMenu.classList.add('hidden');
  document.getElementById('lab-add-cable').textContent = '+ Kabel';
  document.getElementById('lab-add-cable').title = 'Tambah kabel';
});

document.getElementById('lab-toggle-cable-status').addEventListener('click', () => {
  if (labCableStatusMode) {
    setLabCableStatusMode(false);
    return;
  }
  labCableStartId = null;
  labCableStartPort = null;
  labCableStartSide = null;
  labCableType = null;
  document.body.classList.remove('lab-cable-mode');
  document.querySelectorAll('.lab-device.selected').forEach((item) => item.classList.remove('selected'));
  document.getElementById('lab-add-cable').textContent = '+ Kabel';
  document.getElementById('lab-add-cable').title = 'Tambah kabel';
  labDeviceMenu.classList.add('hidden');
  labCableMenu.classList.add('hidden');
  setLabCableStatusMode(true);
});

labCableStatusSelect.addEventListener('change', () => {
  if (labCableStatusMode) setLabCableStatusMode(true);
});

labCableMenu.querySelectorAll('[data-cable-type]').forEach((button) => {
  button.addEventListener('click', () => {
    labCableType = button.dataset.cableType;
    labCableStartId = null;
    labCableStartPort = null;
    labCableStartSide = null;
    document.body.classList.add('lab-cable-mode');
    labCableMenu.classList.add('hidden');
    const cableButton = document.getElementById('lab-add-cable');
    cableButton.textContent = 'Pilih hulu';
    cableButton.title = labCableType === 'FO1'
      ? 'Fiber 1 Core: pilih hulu, jalur, lalu hilir'
      : 'RJ45: pilih hulu, jalur, lalu hilir';
  });
});

const storedLabState = loadLabState();
const savedLabDashboards = loadSavedLabDashboards();
if (savedLabDashboards && savedLabDashboards.length) {
  labDashboards = savedLabDashboards.map((dashboard) => ({
    canvasWidth: DEFAULT_LAB_CANVAS_WIDTH,
    canvasHeight: DEFAULT_LAB_CANVAS_HEIGHT,
    zoom: DEFAULT_LAB_ZOOM,
    ...dashboard
  }));
  const savedActiveDashboardId = localStorage.getItem(LAB_ACTIVE_DASHBOARD_KEY);
  activeLabDashboardId = labDashboards.some((dashboard) => dashboard.id === savedActiveDashboardId)
    ? savedActiveDashboardId
    : labDashboards[0].id;
  loadLabDashboard(getActiveLabDashboard());
} else {
  const dashboard = createEmptyLabDashboard('Wisata 1');
  if (storedLabState) {
    const allDevicesAtOrigin = storedLabState.devices.length > 1
      && storedLabState.devices.every((record) => Number(record.left) === 0 && Number(record.top) === 0);
    const isLegacySample = storedLabState.version !== 2
      && storedLabState.devices.length === 5
      && storedLabState.devices.every((record, index) => (
        record.id === `lab-device-${index + 1}`
        && record.name === ['PC1', 'PC2', 'SW1', 'R1', 'Server'][index]
      ));
    const migratePositions = allDevicesAtOrigin || isLegacySample;
    const legacyPositions = [[60, 90], [60, 300], [240, 195], [430, 195], [700, 195]];
    dashboard.devices = storedLabState.devices.map((record, index) => {
      if (!labDeviceTemplates[record.type] || !/^lab-device-\d+$/.test(record.id)) return null;
      const migratedPosition = legacyPositions[index] || [70 + (index % 10) * 210, 340 + Math.floor(index / 10) * 160];
      const left = migratePositions ? migratedPosition[0] : Number(record.left);
      const top = migratePositions ? migratedPosition[1] : Number(record.top);
      return {
        ...record,
        left: Number.isFinite(left) ? left : migratedPosition[0],
        top: Number.isFinite(top) ? top : migratedPosition[1]
      };
    }).filter(Boolean);
    dashboard.cables = [...storedLabState.cables];
    if (isLegacySample && dashboard.cables.length === 0) {
      dashboard.cables = [
        { start: 'lab-device-1', end: 'lab-device-3', type: 'RJ45' },
        { start: 'lab-device-2', end: 'lab-device-3', type: 'RJ45' },
        { start: 'lab-device-3', end: 'lab-device-4', type: 'RJ45' },
        { start: 'lab-device-4', end: 'lab-device-5', type: 'FO1' }
      ];
    }
  }

  labDashboards = [dashboard];
  activeLabDashboardId = dashboard.id;
  loadLabDashboard(dashboard);
  if (!storedLabState) {
    const pc1 = createLabDevice('PC', 60, 90, 'PC1', {}, null, false);
    const pc2 = createLabDevice('PC', 60, 300, 'PC2', {}, null, false);
    const sw = createLabDevice('SW', 240, 195, 'SW1', {}, null, false);
    const router = createLabDevice('R1', 430, 195, 'R1', {}, null, false);
    const server = createLabDevice('Server', 700, 195, 'Server', {}, null, false);
    drawLabCable(pc1, sw, 'RJ45', false, null, getNextAvailableLabPort(sw));
    drawLabCable(pc2, sw, 'RJ45', false, null, getNextAvailableLabPort(sw));
    drawLabCable(sw, router, 'RJ45', false, getNextAvailableLabPort(sw), null);
    drawLabCable(router, server, 'FO1');
  }
  saveLabState();
}
updateLabSaveControls();
