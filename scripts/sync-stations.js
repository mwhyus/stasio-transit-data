#!/usr/bin/env node
'use strict';

/**
 * Stasio Overpass API Station Sync Script (PRD Sections 6.1-6.3)
 *
 * Fetches KRL Commuter Line Jabodetabek train relations and railway station nodes
 * from OpenStreetMap via the Overpass API, normalizes official 3-letter station codes,
 * reconciles all route_variant definitions (including Cikarang Loop & Bogor-Nambo),
 * validates coordinates, and outputs src/data/stations_v1.json (plus optional manifest.json).
 *
 * Usage:
 *   node scripts/sync-stations.js
 *   node scripts/sync-stations.js --allow-fallback
 *   node scripts/sync-stations.js --manifest=src/data/manifest.json --dry-run
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  JABODETABEK_BBOX,
  KRL_ROUTE_BLUEPRINTS,
  OVERPASS_ENDPOINTS,
  STATION_CODE_LOOKUP,
  STATION_DISPLAY_ALIASES,
} = require('./krl-network-config');

const DEFAULT_OUTPUT_PATH = path.resolve(
  __dirname,
  '..',
  'src',
  'data',
  'stations_v1.json',
);

const DEFAULT_DOWNLOAD_URL =
  process.env.STASIO_STATIONS_DOWNLOAD_URL ||
  'https://mwhyus.github.io/stasio-transit-data/stations_v1.json';

function parseCliArgs(argv) {
  const options = {
    outputPath: DEFAULT_OUTPUT_PATH,
    manifestPath: null,
    downloadUrl: DEFAULT_DOWNLOAD_URL,
    overpassUrl: null,
    timeoutMs: 25_000,
    allowFallback: false,
    dryRun: false,
  };

  for (const arg of argv.slice(2)) {
    if (arg.startsWith('--output=')) {
      options.outputPath = path.resolve(process.cwd(), arg.slice('--output='.length));
    } else if (arg.startsWith('--manifest=')) {
      options.manifestPath = path.resolve(process.cwd(), arg.slice('--manifest='.length));
    } else if (arg.startsWith('--download-url=')) {
      const urlVal = arg.slice('--download-url='.length).trim();
      if (urlVal) {
        options.downloadUrl = urlVal;
      }
    } else if (arg.startsWith('--overpass-url=')) {
      options.overpassUrl = arg.slice('--overpass-url='.length);
    } else if (arg.startsWith('--timeout=')) {
      const parsed = Number.parseInt(arg.slice('--timeout='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 1_000) {
        options.timeoutMs = parsed;
      }
    } else if (arg === '--allow-fallback') {
      options.allowFallback = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    }
  }
  return options;
}

function normalizeStationKey(rawName) {
  if (!rawName || typeof rawName !== 'string') {
    return '';
  }
  return rawName
    .replace(/^(stasiun|station|st\.?)\s+/i, '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function toOfficialDisplayName(rawName) {
  const key = normalizeStationKey(rawName);
  if (STATION_DISPLAY_ALIASES[key]) {
    return STATION_DISPLAY_ALIASES[key];
  }
  return rawName
    .replace(/^(stasiun|station|st\.?)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolves a deterministic, collision-free 3-letter uppercase station code.
 */
function resolveThreeLetterCode(rawName, osmRef, usedCodes) {
  const key = normalizeStationKey(rawName);
  if (STATION_CODE_LOOKUP[key]) {
    return STATION_CODE_LOOKUP[key];
  }

  const cleanedRef = (osmRef || '').replace(/[^a-zA-Z]/g, '').toUpperCase();
  if (cleanedRef.length === 3 && !usedCodes.has(cleanedRef)) {
    return cleanedRef;
  }

  const letters = key.replace(/[^a-z]/g, '').toUpperCase();
  const consonants = letters.replace(/[AEIOU]/g, '');
  const base = (consonants.length >= 3 ? consonants : letters)
    .slice(0, 3)
    .padEnd(3, 'X');

  if (!usedCodes.has(base)) {
    return base;
  }

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const ch of alphabet) {
    const candidate = `${base.slice(0, 2)}${ch}`;
    if (!usedCodes.has(candidate)) {
      return candidate;
    }
  }
  return base;
}

function buildOverpassQuery() {
  const [south, west, north, east] = JABODETABEK_BBOX;
  const bbox = `${south},${west},${north},${east}`;
  // Query only lightweight train route relations and railway station nodes/centers
  // (avoiding `>; out skel` which downloads megabytes of railway track geometry).
  return [
    '[out:json][timeout:25];',
    '(',
    `  relation["route"="train"]["network"~"KRL|Commuter|KAI|Jabodetabek",i](${bbox});`,
    `  relation["route"="train"]["operator"~"KAI|Commuter|KCI",i](${bbox});`,
    `  node["railway"="station"](${bbox});`,
    `  way["railway"="station"](${bbox});`,
    ');',
    'out center tags;',
  ].join('\n');
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchOverpassJson(customUrl, timeoutMs) {
  const endpoints = customUrl ? [customUrl] : OVERPASS_ENDPOINTS;
  const query = buildOverpassQuery();
  const errors = [];

  for (const endpoint of endpoints) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        console.log(`[sync-stations] Querying ${endpoint} (attempt ${attempt})...`);
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            Accept: 'application/json',
            'User-Agent': 'StasioSyncBot/1.0 (https://stasio.app)',
          },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const data = await response.json();
        if (!data || !Array.isArray(data.elements)) {
          throw new Error('Malformed Overpass response: missing elements array');
        }
        return { endpoint, elements: data.elements };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${endpoint} (attempt ${attempt}): ${message}`);
        if (attempt < 2) {
          await sleep(1_500 * attempt);
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  throw new Error(`All Overpass API endpoints failed:\n- ${errors.join('\n- ')}`);
}

function loadExistingFallbackIndex(existingFilePath) {
  const index = new Map([
    // Newly reopened Nambo branch stop fallback if Overpass is unreachable
    ['pondok rajeg', { lat: -6.45815, lng: 106.82269, isUnderground: false }],
  ]);
  if (!fs.existsSync(existingFilePath)) {
    return index;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(existingFilePath, 'utf8'));
    for (const route of parsed.routes ?? []) {
      for (const station of route.stations ?? []) {
        const key = normalizeStationKey(station.name);
        if (key && Number.isFinite(station.lat) && Number.isFinite(station.lng)) {
          index.set(key, {
            lat: station.lat,
            lng: station.lng,
            isUnderground: Boolean(station.is_underground),
          });
        }
      }
    }
  } catch {
    // Ignore malformed existing file
  }
  return index;
}

function indexOverpassElements(elements) {
  const elementsById = new Map();
  const stationIndex = new Map();
  const relations = [];

  for (const el of elements) {
    elementsById.set(`${el.type}:${el.id}`, el);
    if (el.type === 'relation') {
      relations.push(el);
      continue;
    }

    const tags = el.tags ?? {};
    const isStation =
      tags.railway === 'station' ||
      tags.public_transport === 'station' ||
      tags.railway === 'halt';
    const lat = el.lat ?? el.center?.lat;
    const lng = el.lon ?? el.center?.lon;

    if (!isStation || !tags.name || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }

    const key = normalizeStationKey(tags.name);
    if (!key) {
      continue;
    }

    const existing = stationIndex.get(key);
    const hasRef = Boolean(tags.ref || tags['railway:ref']);
    if (!existing || (hasRef && !existing.osmRef)) {
      stationIndex.set(key, {
        name: toOfficialDisplayName(tags.name),
        lat: Number(lat.toFixed(5)),
        lng: Number(lng.toFixed(5)),
        osmRef: tags.ref ?? tags['railway:ref'] ?? null,
        isUnderground: tags.layer === '-1' || tags.tunnel === 'yes',
      });
    }
  }

  return { elementsById, stationIndex, relations };
}

function extractRelationStopNames(relation, elementsById) {
  const stopNames = [];
  const seen = new Set();

  for (const member of relation.members ?? []) {
    const role = (member.role ?? '').toLowerCase();
    if (!role.includes('stop') && !role.includes('station') && !role.includes('platform')) {
      continue;
    }
    const target = elementsById.get(`${member.type}:${member.ref}`);
    const rawName = target?.tags?.name;
    const key = normalizeStationKey(rawName);
    if (key && !seen.has(key)) {
      seen.add(key);
      stopNames.push(toOfficialDisplayName(rawName));
    }
  }
  return stopNames;
}

function isWithinJabodetabek(lat, lng) {
  const [south, west, north, east] = JABODETABEK_BBOX;
  return lat >= south && lat <= north && lng >= west && lng <= east;
}

function buildRoutesDataset({ stationIndex, relations, elementsById, fallbackIndex }) {
  const usedGlobalCodes = new Set(Object.values(STATION_CODE_LOOKUP));
  let matchedRelationCount = 0;
  let liveCoordinateCount = 0;
  let fallbackCoordinateCount = 0;

  const routes = KRL_ROUTE_BLUEPRINTS.map((blueprint) => {
    const matchedRelation = relations.find((rel) => {
      const label = [
        rel.tags?.name,
        rel.tags?.ref,
        rel.tags?.from,
        rel.tags?.to,
        rel.tags?.via,
      ]
        .filter(Boolean)
        .join(' ');
      return blueprint.relationMatcher.test(label);
    });

    if (matchedRelation) {
      matchedRelationCount += 1;
      const osmStops = extractRelationStopNames(matchedRelation, elementsById);
      console.log(
        `[sync-stations] Matched OSM relation #${matchedRelation.id} (${matchedRelation.tags?.name ?? 'unnamed'}) -> ${blueprint.line_id}/${blueprint.route_variant} (${osmStops.length} stops)`,
      );
    }

    const stations = [];
    for (const displayName of blueprint.stations) {
      const key = normalizeStationKey(displayName);
      const osmStation = stationIndex.get(key);
      const fallbackStation = fallbackIndex.get(key);

      let coords = null;
      if (osmStation && isWithinJabodetabek(osmStation.lat, osmStation.lng)) {
        coords = osmStation;
        liveCoordinateCount += 1;
      } else if (fallbackStation) {
        coords = fallbackStation;
        fallbackCoordinateCount += 1;
      }

      if (!coords) {
        throw new Error(
          `Missing valid coordinates for station "${displayName}" on ${blueprint.line_id}/${blueprint.route_variant}.`,
        );
      }

      const code = resolveThreeLetterCode(
        displayName,
        osmStation?.osmRef ?? null,
        usedGlobalCodes,
      );
      usedGlobalCodes.add(code);

      stations.push({
        station_id: code,
        name: displayName,
        sequence: stations.length + 1,
        lat: Number(coords.lat.toFixed(5)),
        lng: Number(coords.lng.toFixed(5)),
        is_underground: Boolean(coords.isUnderground),
      });
    }

    return {
      operator: blueprint.operator,
      line_id: blueprint.line_id,
      line_name: blueprint.line_name,
      short_name: blueprint.short_name,
      color_hex: blueprint.color_hex,
      route_variant: blueprint.route_variant,
      variant_label: blueprint.variant_label,
      stations,
    };
  });

  const nowIso = new Date().toISOString();
  const dateStamp = nowIso.slice(0, 10).replace(/-/g, '.');

  return {
    dataset: {
      schema_version: 1,
      dataset_version: `${dateStamp}-krl-osm`,
      updated_at: nowIso,
      routes,
    },
    stats: {
      matchedRelationCount,
      liveCoordinateCount,
      fallbackCoordinateCount,
      routeCount: routes.length,
    },
  };
}

function validateDataset(dataset) {
  for (const route of dataset.routes) {
    if (!route.stations.length) {
      throw new Error(`Route ${route.line_id}/${route.route_variant} has zero stations.`);
    }
    const seenIds = new Set();
    for (let i = 0; i < route.stations.length; i += 1) {
      const st = route.stations[i];
      if (!/^[A-Z]{3}$/.test(st.station_id)) {
        throw new Error(
          `Station "${st.name}" has invalid non-3-letter code "${st.station_id}".`,
        );
      }
      if (seenIds.has(st.station_id)) {
        throw new Error(
          `Duplicate station_id "${st.station_id}" on ${route.line_id}/${route.route_variant}.`,
        );
      }
      seenIds.add(st.station_id);
      if (st.sequence !== i + 1) {
        throw new Error(`Non-sequential index at ${st.name} on ${route.line_id}.`);
      }
      if (!isWithinJabodetabek(st.lat, st.lng)) {
        throw new Error(`Out-of-bounds coordinates for ${st.name}: ${st.lat}, ${st.lng}`);
      }
    }
  }
}

async function main() {
  const options = parseCliArgs(process.argv);
  const fallbackIndex = loadExistingFallbackIndex(options.outputPath);

  let overpassData = { elements: [], endpoint: 'fallback' };
  try {
    overpassData = await fetchOverpassJson(
      options.overpassUrl,
      options.timeoutMs,
    );
    console.log(
      `[sync-stations] Fetched ${overpassData.elements.length} OSM elements from ${overpassData.endpoint}`,
    );
  } catch (err) {
    if (!options.allowFallback || fallbackIndex.size === 0) {
      console.error(`[sync-stations] ERROR: ${err.message}`);
      console.error(
        '[sync-stations] Re-run with --allow-fallback to use existing bundled coordinates when Overpass is unavailable.',
      );
      process.exit(1);
    }
    console.warn(`[sync-stations] WARN: ${err.message}`);
    console.warn('[sync-stations] Falling back to existing bundled station coordinates.');
  }

  const indexed = indexOverpassElements(overpassData.elements);
  const { dataset, stats } = buildRoutesDataset({
    ...indexed,
    fallbackIndex,
  });

  validateDataset(dataset);

  const serializedDataset = `${JSON.stringify(dataset, null, 2)}\n`;
  const sha256 = crypto
    .createHash('sha256')
    .update(serializedDataset)
    .digest('hex');

  console.log(
    `[sync-stations] Validated ${stats.routeCount} route variants ` +
      `(matched OSM relations: ${stats.matchedRelationCount}, ` +
      `live OSM coords: ${stats.liveCoordinateCount}, ` +
      `fallback coords: ${stats.fallbackCoordinateCount}, sha256: ${sha256.slice(0, 12)}...)`,
  );

  if (options.dryRun) {
    console.log('[sync-stations] Dry run complete — no files written.');
    return;
  }

  fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
  fs.writeFileSync(options.outputPath, serializedDataset, 'utf8');
  console.log(`[sync-stations] Wrote dataset -> ${options.outputPath}`);

  if (options.manifestPath) {
    const uniqueStations = new Set();
    for (const route of dataset.routes) {
      for (const station of route.stations) {
        uniqueStations.add(station.station_id);
      }
    }
    const manifest = {
      schema_version: dataset.schema_version,
      dataset_version: dataset.dataset_version,
      updated_at: dataset.updated_at,
      sha256,
      station_count: uniqueStations.size,
      download_url: options.downloadUrl,
    };
    fs.mkdirSync(path.dirname(options.manifestPath), { recursive: true });
    fs.writeFileSync(
      options.manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
    console.log(`[sync-stations] Wrote OTA manifest -> ${options.manifestPath}`);
  }
}

main().catch((err) => {
  console.error('[sync-stations] Fatal error:', err);
  process.exit(1);
});
