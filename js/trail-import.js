/**
 * trail-import.js — Read trail files into a clean WGS84 FeatureCollection.
 *
 * Formats: GeoJSON, KML, KMZ, GPX, zipped shapefile (.zip with .shp/.dbf/.prj),
 * GeoPackage (one feature layer, read with sql.js and reprojected from its srs_id).
 * normalize() then:
 *   - reprojects GeoJSON that is in a projected CRS (from its "crs" member)
 *   - keeps LineStrings (trails) and Points (waypoints); skips polygons
 *   - joins multi-part lines whose parts touch; splits parts with gaps into
 *     separate trails instead of drawing a straight jump between them
 *   - drops Z/M values, repeated vertices, and lines with < 2 vertices
 *   - finds a name in common attribute fields; renames duplicate names
 * and returns { data, notes } where notes describe anything changed.
 */
const TrailImport = (() => {
  const SHPJS_URL = 'https://cdn.jsdelivr.net/npm/shpjs@6.1.0/dist/shp.min.js';
  const JSZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
  const SQLJS_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.13.0/';   // sql-wasm.js + sql-wasm.wasm
  const JOIN_TOLERANCE_M = 5;
  const NAME_KEYS = ['Name', 'name', 'NAME', 'TrailName', 'trail_name', 'TRAIL_NAME', 'TRAILNAME',
                     'TRL_NAME', 'title', 'Title', 'label', 'Label', 'trail', 'Trail', 'TRAIL'];
  const ACCEPT = '.geojson,.json,.kml,.kmz,.gpx,.zip,.gpkg';

  const scripts = {};
  function loadScript(url) {
    if (!scripts[url]) {
      scripts[url] = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = url;
        s.onload = res;
        s.onerror = () => { delete scripts[url]; rej(new Error('Could not load ' + url)); };
        document.head.appendChild(s);
      });
    }
    return scripts[url];
  }

  let sqlJs = null;
  function loadSqlJs() {
    if (!sqlJs) {
      sqlJs = loadScript(SQLJS_BASE + 'sql-wasm.js')
        .then(() => initSqlJs({ locateFile: f => SQLJS_BASE + f }))
        .catch(e => { sqlJs = null; throw e; });
    }
    return sqlJs;
  }

  /**
   * Parse a File into raw GeoJSON (not yet normalized).
   * For a GeoPackage with several feature layers, chooseLayer(layers) picks one
   * (layers: [{ name, geometryType, count }]); resolving null cancels and
   * parseFile returns null.
   */
  async function parseFile(file, { chooseLayer } = {}) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext === 'gpkg') return readGeoPackage(await file.arrayBuffer(), chooseLayer);
    if (ext === 'zip') return readShapefileZip(await file.arrayBuffer());
    if (ext === 'kmz') return readKmz(await file.arrayBuffer());
    return parseText(await file.text(), ext);
  }

  function parseText(text, ext) {
    if (ext === 'gpx') return GpxUtils.gpxToGeoJSON(text);
    if (ext === 'kml') return KmlUtils.kmlToGeoJSON(text);
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('Not a valid GeoJSON file (' + e.message + ')');
    }
  }

  async function readKmz(buffer) {
    await loadScript(JSZIP_URL);
    const zip = await JSZip.loadAsync(buffer);
    const entry = Object.values(zip.files).find(f => !f.dir && /\.kml$/i.test(f.name));
    if (!entry) throw new Error('No .kml file inside the KMZ');
    return KmlUtils.kmlToGeoJSON(await entry.async('string'));
  }

  async function readShapefileZip(buffer) {
    await loadScript(SHPJS_URL);
    const out = await shp(buffer);
    const list = Array.isArray(out) ? out : [out];
    return { type: 'FeatureCollection', features: list.flatMap(c => c.features || []) };
  }

  // ── GeoPackage ──

  const quoteId = (s) => '"' + String(s).replace(/"/g, '""') + '"';

  function sqlRows(db, sql, params) {
    const stmt = db.prepare(sql);
    try {
      if (params) stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  async function readGeoPackage(buffer, chooseLayer) {
    const bytes = new Uint8Array(buffer);
    if (String.fromCharCode(...bytes.subarray(0, 15)) !== 'SQLite format 3') {
      throw new Error('Not a GeoPackage (the file is not an SQLite database)');
    }
    // WAL-mode files (QGIS often leaves them that way) open as ordinary
    // rollback-journal files; this edits only the in-memory copy.
    if (bytes[18] === 2) bytes[18] = bytes[19] = 1;

    const SQL = await loadSqlJs();
    const db = new SQL.Database(bytes);
    try {
      const layers = gpkgLayers(db);
      if (layers.length === 0) throw new Error('The GeoPackage has no feature layers');
      const layer = layers.length === 1 ? layers[0]
        : chooseLayer ? await chooseLayer(layers)
        : layers.find(l => /LINE/i.test(l.geometryType)) || layers[0];
      if (!layer) return null;
      return await readGpkgLayer(db, layer);
    } finally {
      db.close();
    }
  }

  function gpkgLayers(db) {
    const tables = sqlRows(db, "SELECT name FROM sqlite_master WHERE name IN ('gpkg_contents', 'gpkg_geometry_columns')");
    if (tables.length < 2) throw new Error('Not a GeoPackage (no gpkg_contents table)');
    return sqlRows(db,
      `SELECT g.table_name AS name, g.column_name AS geomColumn, g.geometry_type_name AS geometryType, g.srs_id AS srsId
       FROM gpkg_geometry_columns g JOIN gpkg_contents c ON c.table_name = g.table_name
       WHERE c.data_type = 'features' ORDER BY c.rowid`)
      .map(l => ({ ...l, count: sqlRows(db, `SELECT COUNT(*) AS n FROM ${quoteId(l.name)}`)[0].n }));
  }

  async function readGpkgLayer(db, layer) {
    const cols = sqlRows(db, `PRAGMA table_info(${quoteId(layer.name)})`);
    const fid = cols.find(c => c.pk && /^INTEGER$/i.test(c.type));
    const bools = new Set(cols.filter(c => /^BOOLEAN$/i.test(c.type)).map(c => c.name));
    const { conv, code } = await gpkgProjection(db, layer.srsId);

    const features = [];
    let empty = 0;
    const unsupported = new Map();
    const stmt = db.prepare(`SELECT * FROM ${quoteId(layer.name)}`);
    try {
      const names = stmt.getColumnNames();
      while (stmt.step()) {
        const row = stmt.get();
        const properties = {};
        let geometry = null;
        names.forEach((n, i) => {
          const v = row[i];
          if (n === layer.geomColumn) {
            try {
              geometry = v ? decodeGpkgGeometry(v) : null;
            } catch (e) {
              const what = e instanceof RangeError ? 'damaged' : e.message;   // RangeError: read past the end
              unsupported.set(what, (unsupported.get(what) || 0) + 1);
              geometry = undefined;
            }
          } else if (!(fid && n === fid.name) && !(v instanceof Uint8Array)) {
            properties[n] = bools.has(n) && v != null ? !!v : v;
          }
        });
        if (geometry === null) empty++;
        if (!geometry) continue;
        if (conv) {
          geometry = mapCoords(geometry, c => {
            const p = conv.forward([c[0], c[1]]);
            return c.length > 2 ? [p[0], p[1], c[2]] : p;
          });
        }
        features.push({ type: 'Feature', properties, geometry });
      }
    } finally {
      stmt.free();
    }

    const importNotes = [];
    if (conv) importNotes.push(`Converted coordinates from ${code} to lat/long.`);
    for (const [what, n] of unsupported) {
      importNotes.push(`Skipped ${n} feature${n > 1 ? 's' : ''} with ${what} geometry, which the editor can't read.`);
    }
    if (empty) importNotes.push(`Skipped ${empty} feature${empty > 1 ? 's' : ''} with no geometry.`);
    return { type: 'FeatureCollection', features, importNotes };
  }

  /**
   * proj4 converter from the layer's CRS to WGS84, or conv: null when the
   * coordinates are already lat/long. EPSG codes go through DemCrs; other
   * organizations' CRSs use the WKT definition stored in the file.
   */
  async function gpkgProjection(db, srsId) {
    // -1 and 0 are the spec's "undefined Cartesian / geographic"; normalize()
    // refuses them if the coordinates turn out to be projected.
    if (srsId === -1 || srsId === 0) return { conv: null };
    const srs = sqlRows(db,
      'SELECT organization AS org, organization_coordsys_id AS id, definition FROM gpkg_spatial_ref_sys WHERE srs_id = ?',
      [srsId])[0];
    let def, code;
    if (!srs || /^EPSG$/i.test(srs.org)) {
      code = 'EPSG:' + (srs ? srs.id : srsId);
      def = await DemCrs.defForEpsg(srs ? srs.id : srsId);
    } else if (srs.definition && srs.definition !== 'undefined') {
      code = `${srs.org}:${srs.id}`;
      def = srs.definition;
    } else {
      throw new Error(`The layer's coordinate system (${srs.org}:${srs.id}) has no definition in the file.`);
    }
    let proj;
    try {
      proj = proj4.Proj(def);
    } catch (e) {
      throw new Error(`Could not read the layer's coordinate system (${code}).`);
    }
    return proj.projName === 'longlat' ? { conv: null } : { conv: proj4(def, 'EPSG:4326'), code };
  }

  const WKB_NAMES = { 1: 'Point', 2: 'LineString', 3: 'Polygon', 4: 'MultiPoint', 5: 'MultiLineString',
                      6: 'MultiPolygon', 7: 'GeometryCollection', 8: 'CircularString', 9: 'CompoundCurve',
                      10: 'CurvePolygon', 11: 'MultiCurve', 12: 'MultiSurface' };

  /**
   * GeoPackage binary geometry -> GeoJSON geometry (null when empty).
   * Header: "GP", version, flags (bit 0 byte order, bits 1-3 envelope size,
   * bit 4 empty, bit 5 extension), srs_id, envelope; then WKB with ISO
   * (1000/2000/3000) or EWKB-style high-bit Z/M flags. Keeps Z, drops M.
   */
  function decodeGpkgGeometry(blob) {
    if (blob[0] !== 0x47 || blob[1] !== 0x50) throw new Error('non-GeoPackage');
    const flags = blob[3];
    if (flags & 0x20) throw new Error('extension');
    if (flags & 0x10) return null;
    const envelope = [0, 32, 48, 48, 64][(flags >> 1) & 7];
    if (envelope === undefined) throw new Error('invalid');
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    let pos = 8 + envelope;

    function readWkb() {
      const le = view.getUint8(pos) === 1;
      let type = view.getUint32(pos + 1, le);
      pos += 5;
      let hasZ = !!(type & 0x80000000), hasM = !!(type & 0x40000000);
      if (type & 0x20000000) pos += 4;   // EWKB SRID
      type &= 0x0fffffff;
      if (type > 1000) {
        const dim = Math.floor(type / 1000);
        hasZ = hasZ || dim === 1 || dim === 3;
        hasM = hasM || dim === 2 || dim === 3;
        type %= 1000;
      }
      const step = 8 * (2 + hasZ + hasM);
      const point = () => {
        const c = [view.getFloat64(pos, le), view.getFloat64(pos + 8, le)];
        if (hasZ) c.push(view.getFloat64(pos + 16, le));
        pos += step;
        return c;
      };
      const list = (read) => {
        const n = view.getUint32(pos, le);
        pos += 4;
        return Array.from({ length: n }, () => read());
      };
      switch (type) {
        case 1: return { type: 'Point', coordinates: point() };
        case 2: return { type: 'LineString', coordinates: list(point) };
        case 3: return { type: 'Polygon', coordinates: list(() => list(point)) };
        case 4: case 5: case 6: return { type: WKB_NAMES[type], coordinates: list(() => readWkb().coordinates) };
        default: throw new Error(WKB_NAMES[type] || 'unknown (WKB type ' + type + ')');
      }
    }
    return readWkb();
  }

  // ── Geometry helpers ──

  function haversineM(a, b) {
    const R = 6371008.8, rad = Math.PI / 180;
    const dLat = (b[1] - a[1]) * rad, dLng = (b[0] - a[0]) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function clean2D(coords) {
    const out = [];
    for (const c of coords || []) {
      if (!Array.isArray(c)) continue;
      const p = [Number(c[0]), Number(c[1])];
      if (!isFinite(p[0]) || !isFinite(p[1])) continue;
      if (out.length && haversineM(out[out.length - 1], p) < 0.05) continue;
      out.push(p);
    }
    return out;
  }

  /** Chain parts in file order, reversing a part when that makes its ends meet. */
  function joinParts(parts) {
    const chains = [];
    for (const part of parts) {
      const cur = chains[chains.length - 1];
      if (cur) {
        const end = cur[cur.length - 1];
        if (haversineM(end, part[0]) <= JOIN_TOLERANCE_M) { cur.push(...part.slice(1)); continue; }
        if (haversineM(end, part[part.length - 1]) <= JOIN_TOLERANCE_M) { cur.push(...part.slice(0, -1).reverse()); continue; }
        if (cur.length && haversineM(cur[0], part[part.length - 1]) <= JOIN_TOLERANCE_M) { cur.unshift(...part.slice(0, -1)); continue; }
      }
      chains.push(part.slice());
    }
    return chains;
  }

  function mapCoords(geom, fn) {
    const walk = (a) => (typeof a[0] === 'number' ? fn(a) : a.map(walk));
    return { ...geom, coordinates: walk(geom.coordinates) };
  }

  function firstCoord(features) {
    for (const f of features) {
      let a = f.geometry && f.geometry.coordinates;
      while (Array.isArray(a) && Array.isArray(a[0])) a = a[0];
      if (Array.isArray(a) && a.length >= 2) return a;
    }
    return null;
  }

  function epsgFromCrsMember(crs) {
    const name = crs && crs.properties && crs.properties.name;
    if (!name) return null;
    if (/CRS84/i.test(name)) return 4326;
    const m = /EPSG:{1,2}(\d+)/i.exec(name);
    return m ? parseInt(m[1], 10) : null;
  }

  function nameOf(props) {
    for (const k of NAME_KEYS) {
      const v = props[k];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return null;
  }

  // ── Normalize ──

  async function normalize(input) {
    if (!input || typeof input !== 'object') throw new Error('File does not contain GeoJSON features');
    let features =
      input.type === 'FeatureCollection' ? (input.features || []) :
      input.type === 'Feature' ? [input] :
      input.coordinates ? [{ type: 'Feature', properties: {}, geometry: input }] : null;
    if (!features) throw new Error('File does not contain GeoJSON features');
    features = features.filter(f => f && f.geometry && f.geometry.coordinates);
    if (features.length === 0) {
      throw new Error(['No features with geometry found in file.', ...(input.importNotes || [])].join(' '));
    }

    const notes = [...(input.importNotes || [])];   // from readers that already changed something
    const sample = firstCoord(features);
    if (sample && (Math.abs(sample[0]) > 180 || Math.abs(sample[1]) > 90)) {
      const code = epsgFromCrsMember(input.crs);
      if (!code) {
        throw new Error(`The coordinates look projected (first point ${Math.round(sample[0])}, ${Math.round(sample[1])}) ` +
                        'but the file does not say which coordinate system. Export it in WGS84 (EPSG:4326) lat/long.');
      }
      const conv = proj4(await DemCrs.defForEpsg(code), 'EPSG:4326');
      features = features.map(f => ({ ...f, geometry: mapCoords(f.geometry, c => conv.forward([c[0], c[1]])) }));
      notes.push(`Converted coordinates from EPSG:${code} to lat/long.`);
    }

    const trails = [], points = [];
    let polygons = 0, dropped = 0, splitInto = 0, joined = 0;

    for (const f of features) {
      const props = { ...(f.properties || {}) };
      const g = f.geometry;
      if (g.type === 'Point' || g.type === 'MultiPoint') {
        const pts = g.type === 'Point' ? [g.coordinates] : g.coordinates;
        for (const c of pts) {
          const p = clean2D([c])[0];
          if (p) points.push({ type: 'Feature', properties: { ...props }, geometry: { type: 'Point', coordinates: p } });
        }
        continue;
      }
      if (g.type === 'Polygon' || g.type === 'MultiPolygon') { polygons++; continue; }
      if (g.type !== 'LineString' && g.type !== 'MultiLineString') { dropped++; continue; }

      const parts = (g.type === 'LineString' ? [g.coordinates] : g.coordinates)
        .map(clean2D).filter(p => p.length >= 2);
      if (parts.length === 0) { dropped++; continue; }
      const chains = joinParts(parts);
      if (parts.length > 1) joined += parts.length - chains.length;
      if (chains.length > 1) splitInto += chains.length;

      const base = nameOf(props);
      chains.forEach((c, i) => {
        const p = { ...props };
        if (base) p.Name = chains.length > 1 ? `${base} (part ${i + 1})` : base;
        trails.push({ type: 'Feature', properties: p, geometry: { type: 'LineString', coordinates: c } });
      });
    }

    // Unique names: unnamed trails get "Trail N"; repeats get " (2)", " (3)", ...
    const used = new Map();
    let unnamed = 0, renamed = 0;
    for (const t of trails) {
      let n = t.properties.Name;
      if (!n) { unnamed++; n = `Trail ${unnamed}`; }
      if (used.has(n)) {
        let k = used.get(n) + 1;
        while (used.has(`${n} (${k})`)) k++;
        used.set(n, k);
        n = `${n} (${k})`;
        renamed++;
      }
      used.set(n, used.get(n) || 1);
      t.properties.Name = n;
    }

    if (joined) notes.push(`Joined ${joined} touching line part${joined > 1 ? 's' : ''} into continuous trails.`);
    if (splitInto) notes.push(`Multi-part lines with gaps were split into ${splitInto} separate trails ("… (part 2)") rather than drawn with straight jumps.`);
    if (renamed) notes.push(`Renamed ${renamed} trail${renamed > 1 ? 's' : ''} that shared a name with another.`);
    if (polygons) notes.push(`Skipped ${polygons} polygon feature${polygons > 1 ? 's' : ''} — only lines and points are used.`);
    if (dropped) notes.push(`Skipped ${dropped} feature${dropped > 1 ? 's' : ''} with too few vertices or an unsupported geometry.`);
    if (trails.length === 0 && points.length === 0) throw new Error('No trail lines or waypoints found in the file');

    return { data: { type: 'FeatureCollection', features: [...trails, ...points] }, notes };
  }

  /** Rename incoming trails that collide with names already in use. */
  function dedupeAgainst(existingNames, data) {
    const used = new Set(existingNames);
    let renamed = 0;
    for (const f of data.features) {
      if (f.geometry.type !== 'LineString') continue;
      let n = f.properties.Name, k = 2;
      if (!used.has(n)) { used.add(n); continue; }
      while (used.has(`${n} (${k})`)) k++;
      f.properties.Name = `${n} (${k})`;
      used.add(f.properties.Name);
      renamed++;
    }
    return renamed;
  }

  return { ACCEPT, parseFile, parseText, normalize, dedupeAgainst };
})();
