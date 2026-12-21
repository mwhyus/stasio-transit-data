#!/usr/bin/env node
/**
 * Strict CI & pre-deploy validator for Stasio remote station dataset.
 *
 * Verifies:
 *  1. Valid JSON syntax, schema_version === 1, ISO updated_at, non-empty dataset_version.
 *  2. All required KRL Jabodetabek line_id + route_variant combinations exist.
 *  3. Every station has a unique 3-letter uppercase code (^[A-Z]{3}$), sequential 1..N index,
 *     boolean is_underground, and finite coordinates inside Jabodetabek bounding box.
 *  4. Baseline anti-drop regression guard (--baseline=<path>): blocks unexpected drops in
 *     routes or station counts and catches >5 km coordinate anomalies unless
 *     --allow-station-removal is explicitly passed.
 *  5. Manifest parity: schema_version, dataset_version, updated_at, station_count,
 *     HTTPS download_url, and exact SHA-256 checksum match public/stations_v1.json.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const JABODETABEK_BBOX = {
  south: -6.72,
  west: 106.2,
  north: -6.08,
  east: 107.2,
};

const REQUIRED_ROUTE_KEYS = [
  'RANGKASBITUNG_LINE:DIRECT',
  'BOGOR_LINE:TO_BOGOR',
  'BOGOR_LINE:NAMBO_BRANCH',
  'CIKARANG_LINE:VIA_MANGGARAI',
  'CIKARANG_LINE:VIA_PASAR_SENEN',
  'TANGERANG_LINE:DIRECT',
  'TANJUNG_PRIOK_LINE:DIRECT',
];

const MAX_COORDINATE_SHIFT_METERS = 5_000;

function parseArgs(argv) {
  const opts = {
    datasetPath: path.resolve(process.cwd(), 'public/stations_v1.json'),
    manifestPath: path.resolve(process.cwd(), 'public/manifest.json'),
    baselinePath: null,
    allowStationRemoval: false,
  };

  for (const arg of argv.slice(2)) {
    if (arg.startsWith('--dataset=')) {
      opts.datasetPath = path.resolve(process.cwd(), arg.slice('--dataset='.length));
    } else if (arg.startsWith('--manifest=')) {
      opts.manifestPath = path.resolve(process.cwd(), arg.slice('--manifest='.length));
    } else if (arg.startsWith('--baseline=')) {
      opts.baselinePath = path.resolve(process.cwd(), arg.slice('--baseline='.length));
    } else if (arg === '--allow-station-removal') {
      opts.allowStationRemoval = true;
    }
  }
  return opts;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(a));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms);
}

function validateDatasetObject(dataset, label = 'dataset') {
  assert(typeof dataset === 'object' && dataset !== null, `${label}: root must be an object.`);
  assert(dataset.schema_version === 1, `${label}: expected schema_version === 1, got ${dataset.schema_version}.`);
  assert(
    typeof dataset.dataset_version === 'string' && dataset.dataset_version.trim().length > 0,
    `${label}: dataset_version must be a non-empty string.`,
  );
  assert(isValidIsoTimestamp(dataset.updated_at), `${label}: updated_at must be a valid ISO-8601 timestamp.`);
  assert(Array.isArray(dataset.routes) && dataset.routes.length > 0, `${label}: routes must be a non-empty array.`);

  const seenRouteKeys = new Set();
  const uniqueStations = new Map();

  for (const route of dataset.routes) {
    assert(typeof route === 'object' && route !== null, `${label}: route entry must be an object.`);
    assert(typeof route.operator === 'string' && route.operator.length > 0, `${label}: missing route.operator.`);
    assert(typeof route.line_id === 'string' && route.line_id.length > 0, `${label}: missing route.line_id.`);
    assert(typeof route.line_name === 'string' && route.line_name.length > 0, `${label}: missing route.line_name.`);
    assert(typeof route.short_name === 'string' && route.short_name.length > 0, `${label}: missing route.short_name.`);
    assert(
      typeof route.color_hex === 'string' && /^#[0-9A-Fa-f]{6}$/.test(route.color_hex),
      `${label}: invalid color_hex "${route.color_hex}" on ${route.line_id}.`,
    );
    assert(
      typeof route.route_variant === 'string' && route.route_variant.length > 0,
      `${label}: missing route.route_variant on ${route.line_id}.`,
    );
    assert(
      typeof route.variant_label === 'string' && route.variant_label.length > 0,
      `${label}: missing route.variant_label on ${route.line_id}.`,
    );

    const routeKey = `${route.line_id}:${route.route_variant}`;
    assert(!seenRouteKeys.has(routeKey), `${label}: duplicate route "${routeKey}".`);
    seenRouteKeys.add(routeKey);

    assert(
      Array.isArray(route.stations) && route.stations.length >= 2,
      `${label}: route "${routeKey}" must contain at least 2 stations.`,
    );

    const seenStationIds = new Set();
    for (let i = 0; i < route.stations.length; i += 1) {
      const st = route.stations[i];
      assert(typeof st === 'object' && st !== null, `${label}: station at index ${i} in ${routeKey} is invalid.`);
      assert(
        typeof st.station_id === 'string' && /^[A-Z]{3}$/.test(st.station_id),
        `${label}: station "${st.name}" in ${routeKey} has invalid 3-letter station_id "${st.station_id}".`,
      );
      assert(
        !seenStationIds.has(st.station_id),
        `${label}: duplicate station_id "${st.station_id}" in ${routeKey}.`,
      );
      seenStationIds.add(st.station_id);
      assert(
        typeof st.name === 'string' && st.name.trim().length > 0,
        `${label}: empty station name for "${st.station_id}" in ${routeKey}.`,
      );
      assert(
        st.sequence === i + 1,
        `${label}: non-sequential station sequence at "${st.station_id}" in ${routeKey} (expected ${i + 1}, got ${st.sequence}).`,
      );
      assert(
        typeof st.lat === 'number' &&
          Number.isFinite(st.lat) &&
          st.lat >= JABODETABEK_BBOX.south &&
          st.lat <= JABODETABEK_BBOX.north,
        `${label}: latitude out of Jabodetabek bounds for "${st.station_id}" (${st.lat}).`,
      );
      assert(
        typeof st.lng === 'number' &&
          Number.isFinite(st.lng) &&
          st.lng >= JABODETABEK_BBOX.west &&
          st.lng <= JABODETABEK_BBOX.east,
        `${label}: longitude out of Jabodetabek bounds for "${st.station_id}" (${st.lng}).`,
      );
      assert(
        typeof st.is_underground === 'boolean',
        `${label}: is_underground must be boolean for "${st.station_id}".`,
      );

      if (!uniqueStations.has(st.station_id)) {
        uniqueStations.set(st.station_id, st);
      }
    }
  }

  for (const requiredKey of REQUIRED_ROUTE_KEYS) {
    assert(
      seenRouteKeys.has(requiredKey),
      `${label}: missing required KRL route variant "${requiredKey}".`,
    );
  }

  return { seenRouteKeys, uniqueStations };
}

function compareAgainstBaseline(candidate, candidateSummary, baseline, allowRemoval) {
  const baselineSummary = validateDatasetObject(baseline, 'baseline');

  if (!allowRemoval) {
    assert(
      candidateSummary.uniqueStations.size >= baselineSummary.uniqueStations.size,
      `Regression blocked: unique station count dropped from ${baselineSummary.uniqueStations.size} to ${candidateSummary.uniqueStations.size}. Pass --allow-station-removal for intentional closures.`,
    );

    const baselineRoutes = new Map(
      baseline.routes.map((r) => [`${r.line_id}:${r.route_variant}`, r]),
    );
    for (const route of candidate.routes) {
      const key = `${route.line_id}:${route.route_variant}`;
      const baseRoute = baselineRoutes.get(key);
      if (baseRoute) {
        assert(
          route.stations.length >= baseRoute.stations.length,
          `Regression blocked: station count on ${key} dropped from ${baseRoute.stations.length} to ${route.stations.length}.`,
        );
      }
    }
  }

  for (const [stationId, st] of candidateSummary.uniqueStations.entries()) {
    const baseSt = baselineSummary.uniqueStations.get(stationId);
    if (baseSt) {
      const shiftMeters = haversineMeters(baseSt.lat, baseSt.lng, st.lat, st.lng);
      assert(
        shiftMeters <= MAX_COORDINATE_SHIFT_METERS,
        `Coordinate anomaly blocked: station "${stationId}" (${st.name}) shifted by ${Math.round(shiftMeters)}m (> ${MAX_COORDINATE_SHIFT_METERS}m).`,
      );
    }
  }
}

function validateManifest(manifest, dataset, expectedSha256, expectedStationCount) {
  assert(typeof manifest === 'object' && manifest !== null, 'manifest: root must be an object.');
  assert(manifest.schema_version === 1, `manifest: expected schema_version === 1, got ${manifest.schema_version}.`);
  assert(
    manifest.dataset_version === dataset.dataset_version,
    `manifest: dataset_version "${manifest.dataset_version}" does not match dataset "${dataset.dataset_version}".`,
  );
  assert(
    manifest.updated_at === dataset.updated_at,
    `manifest: updated_at "${manifest.updated_at}" does not match dataset "${dataset.updated_at}".`,
  );
  assert(
    manifest.sha256 === expectedSha256,
    `manifest: sha256 mismatch (expected ${expectedSha256}, got ${manifest.sha256}).`,
  );
  if (manifest.station_count !== undefined) {
    assert(
      manifest.station_count === expectedStationCount,
      `manifest: station_count mismatch (expected ${expectedStationCount}, got ${manifest.station_count}).`,
    );
  }
  assert(
    typeof manifest.download_url === 'string' && manifest.download_url.startsWith('https://'),
    `manifest: download_url must be a valid HTTPS URL, got "${manifest.download_url}".`,
  );
}

function main() {
  const opts = parseArgs(process.argv);
  assert(fs.existsSync(opts.datasetPath), `Dataset file not found: ${opts.datasetPath}`);
  assert(fs.existsSync(opts.manifestPath), `Manifest file not found: ${opts.manifestPath}`);

  const rawDataset = fs.readFileSync(opts.datasetPath, 'utf8');
  const dataset = JSON.parse(rawDataset);
  const sha256 = crypto.createHash('sha256').update(rawDataset).digest('hex');

  const summary = validateDatasetObject(dataset, 'stations_v1.json');

  if (opts.baselinePath && fs.existsSync(opts.baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(opts.baselinePath, 'utf8'));
    compareAgainstBaseline(dataset, summary, baseline, opts.allowStationRemoval);
  }

  const manifest = JSON.parse(fs.readFileSync(opts.manifestPath, 'utf8'));
  validateManifest(manifest, dataset, sha256, summary.uniqueStations.size);

  console.log(
    `[validate-stations] OK — version=${dataset.dataset_version}, routes=${dataset.routes.length}, unique_stations=${summary.uniqueStations.size}, sha256=${sha256.slice(0, 12)}...`,
  );
}

main();
