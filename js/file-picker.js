/**
 * file-picker.js — Dual-mode file picker
 *
 * Server mode:  Uses /api/ endpoints to list and load project files (GPKG + GeoJSON + DEM)
 * Serverless mode:  Uses browser <input type="file"> for direct file selection
 *
 * Auto-detects which mode to use by probing /api/trails on first call.
 */
const FilePicker = (() => {
  const overlay = () => document.getElementById('modal-overlay');
  const title = () => document.getElementById('modal-title');
  const body = () => document.getElementById('modal-body');
  let initialized = false;
  let serverAvailable = null; // null = unknown, true/false after probe
  let cancelChoice = null;    // ends a pending GeoPackage layer choice when the modal closes

  function ensureInit() {
    if (initialized) return;
    initialized = true;
    const closeBtn = document.getElementById('modal-close');
    if (closeBtn) closeBtn.addEventListener('click', close);
    const ov = overlay();
    if (ov) {
      ov.addEventListener('click', (e) => {
        if (e.target === ov) close();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });
  }

  function open(titleText) {
    ensureInit();
    title().textContent = titleText;
    body().innerHTML = '<div class="loading-spinner">Loading...</div>';
    overlay().classList.remove('hidden');
  }

  function close() {
    overlay().classList.add('hidden');
    body().innerHTML = '';
    if (cancelChoice) cancelChoice();
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /** Probe once to check if the local server is running */
  async function checkServer() {
    if (serverAvailable !== null) return serverAvailable;
    try {
      const resp = await fetch('/api/trails', { signal: AbortSignal.timeout(1500) });
      serverAvailable = resp.ok;
    } catch (e) {
      serverAvailable = false;
    }
    console.log('[FilePicker] Server mode:', serverAvailable ? 'available' : 'not available (using browser file input)');
    return serverAvailable;
  }

  // ═══════════════════════════════════════════════
  //  TRAIL PICKER
  // ═══════════════════════════════════════════════

  /**
   * Show trail file picker.
   * Callback: onSelect(geojsonPath, directData, opts)
   *   Server mode:     path for GeoJSON, or directData for GeoPackage/KML/GPX
   *   Serverless mode: directData = parsed (not yet normalized) GeoJSON
   *   opts: { append, fileName }
   */
  async function showTrailPicker(onSelect, { hasTrails } = {}) {
    const hasServer = await checkServer();
    if (hasServer) {
      showTrailPickerServer(onSelect, hasTrails);
    } else {
      showTrailPickerBrowser(onSelect, hasTrails);
    }
  }

  function appendOptionHtml(hasTrails) {
    return hasTrails ? `
      <label class="splash-checkbox" style="margin: 0 0 12px;">
        <input type="checkbox" id="trail-append"> Add to the trails already loaded (instead of replacing them)
      </label>` : '';
  }

  function appendChecked() {
    const el = document.getElementById('trail-append');
    return !!(el && el.checked);
  }

  // ── Server mode trail picker ──
  async function showTrailPickerServer(onSelect, hasTrails) {
    open('Load Trails');

    try {
      const resp = await fetch('/api/trails');
      const data = await resp.json();

      let html = appendOptionHtml(hasTrails);

      // GPKG files (read in the browser; layer list when there are several)
      if (data.gpkg.length > 0) {
        html += '<div class="file-group"><div class="file-group-label">GeoPackage Files</div>';
        for (const f of data.gpkg) {
          const fid = 'gpkg-' + f.path.replace(/[^a-zA-Z0-9]/g, '_');
          html += `<div class="file-item" data-type="gpkg" data-path="${f.path}" id="${fid}">
            <div>
              <div class="file-item-name">${f.name}</div>
              <div class="file-item-dir">${f.dir}</div>
            </div>
            <div class="file-item-meta">${f.size_mb} MB</div>
          </div>
          <div class="layer-list" id="${fid}-layers" style="display:none"></div>`;
        }
        html += '</div>';
      }

      // GeoJSON files (direct load)
      if (data.geojson.length > 0) {
        html += '<div class="file-group"><div class="file-group-label">GeoJSON Files</div>';
        for (const f of data.geojson) {
          html += `<div class="file-item" data-type="geojson" data-path="${f.path}">
            <div>
              <div class="file-item-name">${f.name}</div>
              <div class="file-item-dir">${f.dir}</div>
            </div>
            <div class="file-item-meta">${f.size_mb} MB</div>
          </div>`;
        }
        html += '</div>';
      }

      // KML and GPX files (converted to GeoJSON client-side)
      for (const [key, label] of [['kml', 'KML Files'], ['gpx', 'GPX Files']]) {
        if (!data[key] || data[key].length === 0) continue;
        html += `<div class="file-group"><div class="file-group-label">${label}</div>`;
        for (const f of data[key]) {
          html += `<div class="file-item" data-type="${key}" data-path="${f.path}">
            <div>
              <div class="file-item-name">${f.name}</div>
              <div class="file-item-dir">${f.dir}</div>
            </div>
            <div class="file-item-meta">${f.size_mb} MB</div>
          </div>`;
        }
        html += '</div>';
      }

      body().innerHTML = html;

      // Wire up click handlers
      body().querySelectorAll('.file-item').forEach(el => {
        el.addEventListener('click', async () => {
          const type = el.dataset.type;
          const path = el.dataset.path;
          const opts = { append: appendChecked(), fileName: path.split('/').pop() };

          if (type === 'kml' || type === 'gpx') {
            try {
              el.style.opacity = '0.5';
              const resp = await fetch('/api/file?path=' + encodeURIComponent(path));
              const geojson = TrailImport.parseText(await resp.text(), type);
              close();
              onSelect(null, geojson, opts);
            } catch (err) {
              el.style.opacity = '1';
              alert('Failed to load ' + type.toUpperCase() + ': ' + err.message);
            }
          } else if (type === 'geojson') {
            close();
            onSelect(path, null, opts);
          } else if (type === 'gpkg') {
            const layerDiv = document.getElementById(el.id + '-layers');
            const wasOpen = layerDiv.style.display !== 'none';
            if (cancelChoice) cancelChoice();   // collapses whichever layer list is open
            layerDiv.style.display = 'none';
            if (wasOpen) return;
            layerDiv.style.display = 'block';
            layerDiv.innerHTML = '<div class="loading-spinner">Reading ' + esc(opts.fileName) + '...</div>';

            let layerName = null;
            const chooseLayer = async (layers) => {
              const layer = await chooseGpkgLayer(layerDiv, layers);
              if (layer) layerName = layer.name;
              return layer;
            };
            try {
              const resp = await fetch('/api/file?path=' + encodeURIComponent(path));
              if (!resp.ok) throw new Error('HTTP ' + resp.status);
              const file = new File([await resp.blob()], opts.fileName);
              const data = await TrailImport.parseFile(file, { chooseLayer });
              if (!data) return;   // collapsed the layer list
              const loadOpts = { append: appendChecked(),
                                 fileName: layerName ? `${opts.fileName} (${layerName})` : opts.fileName };
              close();
              onSelect(null, data, loadOpts);
            } catch (err) {
              layerDiv.innerHTML = '<div class="loading-spinner">Error: ' + esc(err.message) + '</div>';
            }
          }
        });
      });

    } catch (err) {
      body().innerHTML = '<div class="loading-spinner">Error: ' + err.message + '</div>';
    }
  }

  // ── Serverless mode trail picker (browser file input) ──
  function showTrailPickerBrowser(onSelect, hasTrails) {
    open('Load Trails');
    body().innerHTML = `
      <div class="file-group">
        <div class="file-group-label">Select a trail file from your computer</div>
        <p style="color: #999; font-size: 13px; margin: 8px 0 16px;">
          GPX (GPS units, phone apps, Trail Router mobile), GeoJSON, KML/KMZ,
          GeoPackage (.gpkg), or a zipped shapefile (.zip containing .shp, .dbf, and .prj).
        </p>
        ${appendOptionHtml(hasTrails)}
        <label class="file-upload-btn">
          <input type="file" accept="${TrailImport.ACCEPT}" id="browser-trail-input" style="display:none">
          Choose Trail File
        </label>
      </div>`;

    const input = document.getElementById('browser-trail-input');
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const opts = { append: appendChecked(), fileName: file.name };
      const chooseLayer = async (layers) => {
        body().innerHTML = `
          <div class="file-group">
            <div class="file-group-label">${esc(file.name)} has ${layers.length} layers. Pick one:</div>
            <div class="layer-list" style="margin-left: 0;"></div>
          </div>`;
        const layer = await chooseGpkgLayer(body().querySelector('.layer-list'), layers);
        if (layer) opts.fileName = `${file.name} (${layer.name})`;
        return layer;
      };
      try {
        body().innerHTML = '<div class="loading-spinner">Reading ' + esc(file.name) + '...</div>';
        const data = await TrailImport.parseFile(file, { chooseLayer });
        if (!data) return;   // closed the layer list
        close();
        onSelect(null, data, opts);
      } catch (err) {
        body().innerHTML = '<div class="loading-spinner">Error: ' + esc(err.message) + '</div>';
      }
    });
  }

  /**
   * List a GeoPackage's feature layers in `listEl`; resolves the clicked one,
   * or null if the modal closes or another layer list replaces this one.
   */
  function chooseGpkgLayer(listEl, layers) {
    if (cancelChoice) cancelChoice();
    return new Promise(resolve => {
      const finish = (layer) => { cancelChoice = null; resolve(layer); };
      cancelChoice = () => { listEl.style.display = 'none'; finish(null); };
      listEl.innerHTML = layers.map((l, i) => `
        <div class="layer-item" data-index="${i}">
          <span class="layer-item-name">${esc(l.name)}</span>
          <span class="layer-item-type">${esc(l.geometryType)}, ${l.count} feature${l.count === 1 ? '' : 's'}</span>
        </div>`).join('');
      listEl.querySelectorAll('.layer-item').forEach(el => {
        el.addEventListener('click', () => {
          const layer = layers[+el.dataset.index];
          listEl.innerHTML = '<div class="loading-spinner">Reading ' + esc(layer.name) + '...</div>';
          finish(layer);
        });
      });
    });
  }

  // ═══════════════════════════════════════════════
  //  DEM PICKER
  // ═══════════════════════════════════════════════

  /**
   * Show DEM file picker.
   * Callback signatures:
   *   Server mode:    onSelect(url)         — URL string for fetch
   *   Serverless mode: onSelect(null, arrayBuffer, fileName)  — raw ArrayBuffer + name
   */
  async function showDemPicker(onSelect) {
    const hasServer = await checkServer();
    if (hasServer) {
      showDemPickerServer(onSelect);
    } else {
      showDemPickerBrowser(onSelect);
    }
  }

  // ── Server mode DEM picker ──
  async function showDemPickerServer(onSelect) {
    open('Load DEM');

    try {
      const resp = await fetch('/api/dems');
      const data = await resp.json();

      let html = '';

      if (data.dems.length > 0) {
        html += '<div class="file-group"><div class="file-group-label">DEM Rasters</div>';
        for (const f of data.dems) {
          html += `<div class="file-item" data-path="${f.path}" data-name="${f.name}" data-size="${f.size_mb}">
            <div>
              <div class="file-item-name">${f.name}</div>
              <div class="file-item-dir">${f.dir}</div>
            </div>
            <div class="file-item-meta">${f.size_mb} MB</div>
          </div>`;
        }
        html += '</div>';
      }

      if (data.all.length > data.dems.length) {
        const others = data.all.filter(f =>
          !data.dems.find(d => d.path === f.path));
        if (others.length > 0) {
          html += '<div class="file-group"><div class="file-group-label">Other Rasters</div>';
          for (const f of others) {
            html += `<div class="file-item" data-path="${f.path}" data-name="${f.name}" data-size="${f.size_mb}">
              <div>
                <div class="file-item-name">${f.name}</div>
                <div class="file-item-dir">${f.dir}</div>
              </div>
              <div class="file-item-meta">${f.size_mb} MB</div>
            </div>`;
          }
          html += '</div>';
        }
      }

      body().innerHTML = html;

      body().querySelectorAll('.file-item').forEach(el => {
        el.addEventListener('click', () => {
          close();
          const url = '/api/file?path=' + encodeURIComponent(el.dataset.path);
          const fileName = el.dataset.name || el.dataset.path.split('/').pop();
          const fileSizeBytes = Math.round(parseFloat(el.dataset.size || '0') * 1024 * 1024);
          onSelect(url, null, fileName, fileSizeBytes);
        });
      });

    } catch (err) {
      body().innerHTML = '<div class="loading-spinner">Error: ' + err.message + '</div>';
    }
  }

  // ── Serverless mode DEM picker (browser file input) ──
  function showDemPickerBrowser(onSelect) {
    open('Load DEM');
    body().innerHTML = `
      <div class="file-group">
        <div class="file-group-label">Select a GeoTIFF DEM file from your computer</div>
        <p style="color: #999; font-size: 13px; margin: 8px 0 16px;">
          Select a .tif or .tiff elevation raster in UTM, lat/long, or another EPSG
          projection (State Plane, Albers, ...). Only the parts you process are read,
          so large lidar files are fine.
        </p>
        <label class="file-upload-btn">
          <input type="file" accept=".tif,.tiff" id="browser-dem-input" style="display:none">
          Choose GeoTIFF File
        </label>
      </div>`;

    const input = document.getElementById('browser-dem-input');
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file) return;
      close();
      // Pass the File itself (read lazily), filename, and size
      onSelect(null, file, file.name, file.size);
    });
  }

  return { showTrailPicker, showDemPicker, close, checkServer };
})();
