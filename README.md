# Stasio Transit Data

Canonical OpenStreetMap-derived KRL Commuter Line Jabodetabek station dataset published over HTTPS via **GitHub Pages** for the **Stasio** mobile application.

## Published Endpoints

- **Manifest:** `manifest.json` (`schema_version`, `dataset_version`, `updated_at`, `sha256`, `station_count`, `download_url`)
- **Dataset:** `stations_v1.json` (all KRL Jabodetabek lines, route variants, 3-letter station codes, sequential order, and coordinates)

## Local Usage

```bash
# Sync latest station coordinates from OpenStreetMap Overpass API
npm run sync

# Validate JSON schema, Jabodetabek bounds, station count & SHA-256 manifest parity
npm run validate
```

## CI/CD Guarantees

- **`validate-and-deploy.yml`:** Validates every PR and deploys `public/` to GitHub Pages on push to `main`.
- **`sync-osm-automated.yml`:** Runs weekly (and via manual `workflow_dispatch`) to fetch fresh Overpass data, block unexpected station drops or coordinate anomalies against the current baseline, deploy automatically if valid, and open a GitHub Issue without overwriting live data if validation fails.
- **Zero Secrets:** Uses built-in GitHub Actions `GITHUB_TOKEN` permissions only.
