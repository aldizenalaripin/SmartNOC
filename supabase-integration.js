let sharedLabStateReady = false;
let lastSharedLabUpdatedAt = null;
let lastSharedLabRevision = null;
let sharedLabSaveQueue = Promise.resolve();
let sharedLabSavePending = 0;
let lastSharedLabRefresh = 0;

function getLocalLabSnapshot() {
  captureActiveLabDashboard();
  return {
    dashboards: JSON.parse(JSON.stringify(labDashboards)),
    activeDashboardId: activeLabDashboardId
  };
}

function applySharedLabState(data) {
  validateLabBackup({
    format: 'smartnoc-network-lab',
    version: 1,
    dashboards: data.dashboards,
    activeDashboardId: data.active_dashboard_id
  });
  labDashboards = JSON.parse(JSON.stringify(data.dashboards));
  activeLabDashboardId = data.active_dashboard_id;
  loadLabDashboard(getActiveLabDashboard());
  try {
    localStorage.setItem(LAB_DASHBOARDS_STORAGE_KEY, JSON.stringify({
      version: 1,
      dashboards: labDashboards
    }));
    localStorage.setItem(LAB_ACTIVE_DASHBOARD_KEY, activeLabDashboardId);
  } catch (error) {
    console.error('Gagal membuat cache lokal Network Lab.', error);
  }
  hasUnsavedLabChanges = false;
}

async function loadSharedLabState() {
  const { data, error } = await supabaseClient
    .from('network_lab_state')
    .select('dashboards, active_dashboard_id, updated_at, revision')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    throw new Error('Data Network Lab bersama belum disiapkan. Jalankan SQL setup Network Lab di Supabase.');
  }
  if (!Array.isArray(data.dashboards) || !Number.isSafeInteger(data.revision) || data.revision < 0) {
    throw new Error('Format data Network Lab di cloud tidak valid.');
  }

  if (data.dashboards.length === 0) {
    const shouldImportLocal = confirm(
      'Data Network Lab bersama masih kosong. Unggah semua dashboard dari browser ini ke cloud?'
    );
    if (!shouldImportLocal) {
      sharedLabStateReady = false;
      updateLabSaveControls('Cloud kosong; data lokal tidak diubah. Login kembali dari browser sumber untuk mengunggah.', true);
      return;
    }

    const localState = getLocalLabSnapshot();
    const { data: savedData, error: saveError } = await supabaseClient
      .from('network_lab_state')
      .update({
        dashboards: localState.dashboards,
        active_dashboard_id: localState.activeDashboardId,
        updated_at: new Date().toISOString(),
        revision: data.revision + 1
      })
      .eq('id', 1)
      .eq('revision', data.revision)
      .select('dashboards, active_dashboard_id, updated_at, revision')
      .maybeSingle();
    if (saveError) throw saveError;
    if (savedData) {
      Object.assign(data, savedData);
    } else {
      const { data: latest, error: refreshError } = await supabaseClient
        .from('network_lab_state')
        .select('dashboards, active_dashboard_id, updated_at, revision')
        .eq('id', 1)
        .maybeSingle();
      if (refreshError) throw refreshError;
      if (!latest || !Array.isArray(latest.dashboards) || !latest.dashboards.length
        || !Number.isSafeInteger(latest.revision) || latest.revision < 0) {
        throw new Error('Data Network Lab cloud berubah saat inisialisasi; coba muat ulang.');
      }
      Object.assign(data, latest);
    }
  }

  applySharedLabState(data);
  lastSharedLabUpdatedAt = data.updated_at;
  lastSharedLabRevision = data.revision;
  sharedLabStateReady = true;
  updateLabSaveControls('Network Lab tersinkron ke cloud');
}

async function tryLoadSharedLabState() {
  sharedLabStateReady = false;
  try {
    await loadSharedLabState();
  } catch (error) {
    console.error('Gagal memuat data Network Lab bersama.', error);
    updateLabSaveControls(`Cloud Network Lab belum siap: ${error.message}`, true);
  }
}

async function refreshSharedLabState() {
  if (!sharedLabStateReady || sharedLabSavePending || hasUnsavedLabChanges
    || Date.now() - lastSharedLabRefresh < 5000) return;
  lastSharedLabRefresh = Date.now();
  const { data, error } = await supabaseClient
    .from('network_lab_state')
    .select('dashboards, active_dashboard_id, updated_at, revision')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return;
  if (!Number.isSafeInteger(data.revision) || data.revision < 0) {
    throw new Error('Versi data Network Lab dari cloud tidak valid.');
  }
  if (data.revision === lastSharedLabRevision) return;
  applySharedLabState(data);
  lastSharedLabUpdatedAt = data.updated_at;
  lastSharedLabRevision = data.revision;
  updateLabSaveControls('Data Network Lab diperbarui dari cloud');
}

function queueSharedLabStateSave() {
  if (!sharedLabStateReady) {
    const message = canEditMap()
      ? 'Hanya tersimpan di browser ini; data Network Lab cloud belum siap. Periksa setup Supabase atau muat ulang setelah setup.'
      : 'Hanya tersimpan di browser ini; login untuk menyinkronkan Network Lab ke cloud.';
    updateLabSaveControls(message, true);
    return;
  }
  if (!canEditMap()) {
    updateLabSaveControls('Hanya tersimpan di browser ini; login untuk menyinkronkan Network Lab ke cloud.', true);
    return;
  }
  sharedLabSavePending++;
  sharedLabSaveQueue = sharedLabSaveQueue
    .then(async () => {
      if (!sharedLabStateReady) return;
      const snapshot = getLocalLabSnapshot();
      updateLabSaveControls('Menyimpan Network Lab ke cloud...');
      const { data, error } = await supabaseClient
        .from('network_lab_state')
        .update({
          dashboards: snapshot.dashboards,
          active_dashboard_id: snapshot.activeDashboardId,
          updated_at: new Date().toISOString(),
          revision: lastSharedLabRevision + 1
        })
        .eq('id', 1)
        .eq('revision', lastSharedLabRevision)
        .select('updated_at, revision')
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        const { data: latest, error: refreshError } = await supabaseClient
          .from('network_lab_state')
          .select('dashboards, active_dashboard_id, updated_at, revision')
          .eq('id', 1)
          .maybeSingle();
        if (refreshError) throw refreshError;
        if (!latest || !Array.isArray(latest.dashboards)
          || !Number.isSafeInteger(latest.revision) || latest.revision < 0) {
          throw new Error('Data terbaru Network Lab tidak dapat dimuat setelah konflik.');
        }
        applySharedLabState(latest);
        lastSharedLabUpdatedAt = latest.updated_at;
        lastSharedLabRevision = latest.revision;
        updateLabSaveControls('Konflik perubahan: data cloud terbaru dimuat. Terapkan ulang perubahan Anda.', true);
        return;
      }
      lastSharedLabUpdatedAt = data.updated_at;
      lastSharedLabRevision = data.revision;
      updateLabSaveControls('Network Lab tersimpan di cloud');
    })
    .catch((error) => {
      console.error('Gagal menyimpan Network Lab ke Supabase.', error);
      hasUnsavedLabChanges = true;
      updateLabSaveControls(`Gagal sinkron ke cloud: ${error.message}`, true);
    })
    .finally(() => {
      sharedLabSavePending = Math.max(0, sharedLabSavePending - 1);
    });
}

async function loadSharedState() {
  const { data, error } = await supabaseClient
    .from('network_state')
    .select('nodes, links, updated_at')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    throw new Error('Data peta belum tersedia. Pastikan tabel network_state sudah dibuat.');
  }
  if (!Array.isArray(data.nodes) || !Array.isArray(data.links)) {
    throw new Error('Format data di tabel network_state tidak valid.');
  }

  if (data.nodes.length === 0 && data.links.length === 0 && (nodes.length || links.length)) {
    const shouldImportLocal = confirm(
      'Data peta bersama masih kosong. Gunakan data dari browser ini sebagai data awal bersama?'
    );
    if (shouldImportLocal) {
      const { data: savedData, error: saveError } = await supabaseClient
        .from('network_state')
        .update({
          nodes,
          links,
          updated_at: new Date().toISOString()
        })
        .eq('id', 1)
        .select('nodes, links, updated_at')
        .single();
      if (saveError) throw saveError;
      data.nodes = savedData.nodes;
      data.links = savedData.links;
      data.updated_at = savedData.updated_at;
    }
  }

  nodes = data.nodes;
  links = data.links;
  lastSharedUpdatedAt = data.updated_at;
  try {
    localStorage.setItem(STORAGE_NODES, JSON.stringify(nodes));
    localStorage.setItem(STORAGE_LINKS, JSON.stringify(links));
  } catch (error) {
    console.error('Gagal membuat cache lokal data cloud.', error);
  }

  sharedStateReady = true;
  renderMap();
  focusMapOnNodes(nodes);
  document.getElementById('auth-gate').classList.add('hidden');
  document.getElementById('btn-logout').hidden = false;
  setSyncStatus('Terhubung ke cloud - Editor');
}

async function refreshSharedState() {
  if (!sharedStateReady || sharedSavePending || Date.now() - lastSharedRefresh < 5000) return;
  lastSharedRefresh = Date.now();
  const { data, error } = await supabaseClient
    .from('network_state')
    .select('nodes, links, updated_at')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.updated_at === lastSharedUpdatedAt) return;
  if (!Array.isArray(data.nodes) || !Array.isArray(data.links)) {
    throw new Error('Format data dari cloud tidak valid.');
  }

  nodes = data.nodes;
  links = data.links;
  lastSharedUpdatedAt = data.updated_at;
  localStorage.setItem(STORAGE_NODES, JSON.stringify(nodes));
  localStorage.setItem(STORAGE_LINKS, JSON.stringify(links));
  renderMap();
  setSyncStatus('Data diperbarui dari cloud');
}

function queueSharedStateSave() {
  if (!canEditMap()) {
    setSyncStatus('Mode lihat saja');
    return;
  }
  const snapshot = {
    nodes: JSON.parse(JSON.stringify(nodes)),
    links: JSON.parse(JSON.stringify(links))
  };
  sharedSavePending++;
  sharedSaveQueue = sharedSaveQueue
    .then(async () => {
      if (!sharedStateReady) return;
      setSyncStatus('Menyimpan ke cloud...');
      const { data, error } = await supabaseClient
        .from('network_state')
        .update({
          nodes: snapshot.nodes,
          links: snapshot.links,
          updated_at: new Date().toISOString()
        })
        .eq('id', 1)
        .eq('updated_at', lastSharedUpdatedAt)
        .select('updated_at')
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        const { data: latest, error: refreshError } = await supabaseClient
          .from('network_state')
          .select('nodes, links, updated_at')
          .eq('id', 1)
          .maybeSingle();
        if (refreshError) throw refreshError;
        if (!latest || !Array.isArray(latest.nodes) || !Array.isArray(latest.links)) {
          throw new Error('Data terbaru tidak dapat dimuat setelah konflik perubahan.');
        }
        nodes = latest.nodes;
        links = latest.links;
        lastSharedUpdatedAt = latest.updated_at;
        localStorage.setItem(STORAGE_NODES, JSON.stringify(nodes));
        localStorage.setItem(STORAGE_LINKS, JSON.stringify(links));
        renderMap();
        throw new Error('Ada perubahan dari pengguna lain. Data terbaru sudah dimuat; ulangi perubahan Anda.');
      }
      lastSharedUpdatedAt = data.updated_at;
      setSyncStatus('Tersimpan di cloud');
    })
    .catch((error) => {
      console.error('Gagal menyimpan data ke Supabase.', error);
      setSyncStatus(`Gagal sinkron: ${error.message}`, true);
      alert(`Data lokal tersimpan, tetapi sinkronisasi cloud gagal: ${error.message}`);
    })
    .finally(() => {
      sharedSavePending = Math.max(0, sharedSavePending - 1);
    });
}

async function initializeSupabase() {
  const authForm = document.getElementById('auth-form');
  const authButton = document.getElementById('auth-submit');
  const projectUrl = String(window.SMARTNOC_SUPABASE_URL || '').replace(/\/rest\/v1\/?$/, '');
  const publishableKey = window.SMARTNOC_SUPABASE_PUBLISHABLE_KEY;

  if (!window.supabase || !projectUrl || !publishableKey
    || projectUrl.includes('YOUR_PROJECT_ID')
    || publishableKey.includes('PASTE_')) {
    setAuthMessage('Isi Project URL dan Publishable key di supabase-config.js.', 'error');
    return;
  }

  const fetchWithTimeout = (input, init = {}) => {
    const controller = new AbortController();
    const upstreamSignal = init.signal;
    const abortFromUpstream = () => controller.abort();
    if (upstreamSignal) {
      if (upstreamSignal.aborted) controller.abort();
      else upstreamSignal.addEventListener('abort', abortFromUpstream, { once: true });
    }

    const timeoutId = window.setTimeout(() => controller.abort(), 20000);
    return window.fetch(input, { ...init, signal: controller.signal })
      .catch((error) => {
        if (controller.signal.aborted && !upstreamSignal?.aborted) {
          throw new Error('Permintaan ke Supabase melewati batas waktu 20 detik. Periksa koneksi internet lalu coba lagi.');
        }
        throw error;
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        upstreamSignal?.removeEventListener('abort', abortFromUpstream);
      });
  };

  try {
    supabaseClient = window.supabase.createClient(projectUrl, publishableKey, {
      global: { fetch: fetchWithTimeout }
    });
  } catch (error) {
    console.error('Konfigurasi Supabase tidak valid.', error);
    setAuthMessage(`Konfigurasi Supabase tidak valid: ${error.message}`, 'error');
    return;
  }
  authButton.disabled = false;

  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    authButton.disabled = true;
    authButton.textContent = 'Memuat...';
    setAuthMessage('Menghubungkan ke Supabase...', 'success');
    try {
      const { data: signInData, error } = await supabaseClient.auth.signInWithPassword({
        email: document.getElementById('auth-email').value.trim(),
        password: document.getElementById('auth-password').value
      });
      if (error) throw error;
      setMapAccessRole('editor');
      setAuthMessage('Login berhasil, sedang memuat data peta...', 'success');
      await loadSharedState();
      await tryLoadSharedLabState();
      setAuthMessage('', 'success');
    } catch (error) {
      console.error('Gagal masuk atau memuat data bersama.', error);
      setAuthMessage(`Gagal masuk atau memuat data: ${error.message}`, 'error');
    } finally {
      authButton.disabled = false;
      authButton.textContent = 'Masuk';
    }
  });

  document.getElementById('btn-logout').addEventListener('click', async () => {
    try {
      const { error } = await supabaseClient.auth.signOut();
      if (error) throw error;
      sharedStateReady = false;
      sharedLabStateReady = false;
      setMapAccessRole('viewer');
      document.getElementById('btn-logout').hidden = true;
      document.getElementById('auth-gate').classList.remove('hidden');
      setAuthMessage('Anda sudah keluar.', 'success');
      setSyncStatus('');
    } catch (error) {
      console.error('Gagal keluar dari Supabase.', error);
      alert(`Gagal keluar: ${error.message}`);
    }
  });

  try {
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) throw error;
    if (data.session) {
      setMapAccessRole('editor');
      await loadSharedState();
      await tryLoadSharedLabState();
    } else {
      setAuthMessage('Masuk dengan akun yang sudah diundang.', 'success');
    }
  } catch (error) {
    console.error('Gagal memeriksa sesi atau memuat data.', error);
    setAuthMessage(`Gagal memeriksa sesi atau memuat data: ${error.message}`, 'error');
  }
}

initializeSupabase().catch((error) => {
  console.error('Gagal memulai Supabase.', error);
  setAuthMessage(`Gagal memulai Supabase: ${error.message}`, 'error');
});

window.addEventListener('focus', () => {
  refreshSharedState().catch((error) => {
    console.error('Gagal memeriksa pembaruan Supabase.', error);
    setSyncStatus(`Gagal memuat pembaruan: ${error.message}`, true);
  });
  refreshSharedLabState().catch((error) => {
    console.error('Gagal memeriksa pembaruan Network Lab.', error);
    updateLabSaveControls(`Gagal memuat pembaruan cloud: ${error.message}`, true);
  });
});

window.setInterval(() => {
  refreshSharedLabState().catch((error) => {
    console.error('Gagal memeriksa pembaruan Network Lab.', error);
    updateLabSaveControls(`Gagal memuat pembaruan cloud: ${error.message}`, true);
  });
}, 10000);
