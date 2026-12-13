# Changelog

## 1.5.0
- **Manual data rescue for history gaps** (Homebridge host, plugin or inverter offline). The inverter keeps no history readable over the LAN, so the rescue uses, in order:
  1. 1-minute power curves from GoodWe's **SEMS+** cloud (optional; account in *Rescate de datos → Cuenta SEMS+*),
  2. SEMS+ daily totals for days without a curve (absurd cloud values are ignored),
  3. the inverter's lifetime PV counter: solar energy produced during the gap that no other source explains, spread over the gap's daylight hours.
- Start it from the dashboard (*Rescatar datos*, which lists the gaps of the last 92 days) or the *Rescatar datos* button on the settings page. Runs in the background; `GET /api/gaps`, `GET /api/rescue`, `POST /api/rescue {from, to}` (same-origin only, max 92 days).
- **Rescued data is marked**: readings get `source = 'sems'`, days get a `rescue` marker. The dashboard shades rescued time in the power chart, adds an *Origen* column (Local, SEMS+ curva, SEMS+ diario, Estimado) to the daily table and a dot on the daily chart; both CSV exports gain an `origen` column. Running the rescue again recomputes instead of adding twice. Local readings always win over cloud ones.
- The database is migrated automatically (two new nullable columns).

## 1.4.0
- **The web dashboard is now opt-in** (`web.enabled` defaults to `false`). If you use the dashboard, the CSV export or the test buttons on the settings page, turn it on in *Panel web*. Configs that already set `"enabled": true` are unaffected.
- `POST` actions (test notification, HomeKit test) only accept requests whose `Origin` is the same local host (the dashboard or the Homebridge UI), so a third-party web page cannot trigger them through your browser.
- The settings page explains when the dashboard is off instead of failing to connect.
- Display name is now "GoodWe ES". README: Verified by Homebridge badge and a security section.

## 1.3.2
- The history database is now always stored inside the Homebridge storage directory (`goodwe-es-data/goodwe.db`). The `history.dbPath` option was removed; if it is still set, it is ignored with a warning in the log.

## 1.3.1
- Homebridge verification fixes: declare the `supports-hap` keyword and use a schema-level `required` array in `config.schema.json`.

## 1.3.0
- New Pushover push channel (app token + user key, optional device and sound). Grid outages use high priority (1) or emergency (2, repeats until acknowledged, configurable retry/expire); minor notices can be sent silently.

## 1.2.1
- Daily house consumption is now integrated from house power (the inverter's own load counter misses loads fed straight from the grid).
- Clearer log line when raw readings are kept forever.

## 1.2.0
- Daily-total light sensors: consumption, grid import/export, battery charge/discharge (kWh), for the Homebridge UI Accessories widget or the Home app.

## 1.1.0
- SQLite history (Node's built-in `node:sqlite`): raw readings at a configurable interval, daily summary, raw-data retention.
- LAN-only web dashboard (live and daily views, table or chart) and streamed CSV export by date range.
- Grid-outage and over-temperature alerts as HomeKit contact sensors and push notifications (ntfy, Telegram, webhook).
- Custom settings page in the Homebridge UI.

## 1.0.0
- Local UDP reader (AA55 protocol, port 8899) exposing power, energy, battery and temperature sensors.
