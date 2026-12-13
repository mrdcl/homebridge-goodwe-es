# homebridge-goodwe-es

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Local Homebridge plugin for **GoodWe ES / EM hybrid inverters** (for example GW5048D-ES). It reads the inverter over the LAN with the AA55 UDP protocol on port 8899. No cloud account and no npm dependencies; the SEMS+ cloud is only used if you turn on the optional gap rescue.

*Versión en español más abajo.*

## Features

- **HomeKit sensors**
  - Live readings: solar power, house load, grid import and export (W), battery SOC (shown as humidity with a battery service), inverter and battery temperature.
  - Daily totals in kWh: generation, consumption, grid import and export, battery charge and discharge.
- **History** in a separate SQLite file using Node's built-in `node:sqlite`.
  - Raw readings are stored at a configurable interval, with configurable retention.
  - A daily summary is kept forever.
- **Web dashboard** (opt-in: set `web.enabled`), reachable from the LAN or Tailscale only, on port 8582 by default.
  - Live and daily views, each as a table or a chart.
  - The page can be embedded in any dashboard that has an iframe widget.
- **CSV export** for any date range.
  - Covers raw readings, daily summaries or events.
  - Streamed, so there is no row limit.
  - Excel-friendly or standard format.
- **Manual gap rescue** (see below): fills holes in the history from GoodWe's SEMS+ cloud or the inverter's own counter, and marks what was rescued.
- **Alerts** for grid outage (and its restoration) and for inverter or battery over-temperature.
  - Each alert is a HomeKit contact sensor (closed = normal, open = alert), so the Home app can notify you.
  - Optional push channels: [Pushover](https://pushover.net), [ntfy](https://ntfy.sh), Telegram, or a generic webhook (n8n, Home Assistant, …).
- **Custom settings page** in the Homebridge UI.
  - Shows the plugin status and links to the dashboard and the CSV export.
  - Has buttons to send a test notification and to test the HomeKit alert sensors.
  - These need the web dashboard to be enabled.

> The configuration UI and the default accessory names are in Spanish. You can rename the accessories in the Home app.

Energy values are sent to HomeKit as light sensors, because HomeKit has no power characteristic. The number you see is W or kWh, even though the Home app labels it "lux".

## Requirements

- Homebridge 1.6 or newer, including 2.x.
- **Node.js 22.13 or newer**, which is the first version where `node:sqlite` is available without a flag. On Node 22 you may see an "ExperimentalWarning" for SQLite; it is harmless.
- A GoodWe ES/EM inverter with its Wi-Fi/LAN module reachable from the Homebridge host on UDP port 8899. Give the inverter a fixed IP in your router.

## Installation

Search for **"GoodWe ES"** in the Homebridge UI *Plugins* tab, or run:

```bash
npm install -g homebridge-goodwe-es
```

## Configuration

Use the plugin settings page in the Homebridge UI. A minimal `config.json` block looks like this:

```json
{
  "platform": "GoodWeES",
  "name": "GoodWe",
  "host": "192.168.1.50"
}
```

Full example, with every section optional:

```json
{
  "platform": "GoodWeES",
  "host": "192.168.1.50",
  "pollInterval": 10,
  "history": { "enabled": true, "rawInterval": 60, "rawRetentionDays": 180 },
  "web": { "enabled": true, "port": 8582, "bind": "0.0.0.0", "allowPublic": false },
  "alerts": {
    "homekit": true,
    "notifyRecovery": true,
    "outage": { "enabled": true, "voltageThreshold": 100, "debounceSeconds": 30, "restoreSeconds": 60 },
    "temperature": { "enabled": true, "inverterMax": 60, "batteryMax": 45, "hysteresis": 3, "cooldownMinutes": 30 }
  },
  "notify": {
    "pushover": { "enabled": false, "token": "", "user": "", "device": "", "sound": "", "urgentPriority": 1, "quietDefault": false, "retry": 120, "expire": 1800 },
    "ntfy": { "enabled": true, "server": "https://ntfy.sh", "topic": "choose-a-long-random-topic" },
    "telegram": { "enabled": false, "botToken": "", "chatId": "" },
    "webhook": { "enabled": false, "url": "https://example.com/hook", "authHeader": "" }
  }
}
```

**Where the data goes**

- The database is always stored at `<Homebridge storage>/goodwe-es-data/goodwe.db`. To keep it on another disk, mount or symlink that folder (the old `history.dbPath` option was removed in 1.3.2 and is ignored).
- Set `rawRetentionDays: 0` to keep raw readings forever.

**Secrets**

- Pushover keys, bot tokens, ntfy tokens and webhook headers live only in your Homebridge config.
- Anyone who knows an ntfy.sh topic can read it, so pick a long random one.

### Pushover

1. Install the Pushover app on your phone and sign in. Your **User Key** is shown on the [pushover.net](https://pushover.net) dashboard.
2. Create an application at [pushover.net/apps/build](https://pushover.net/apps/build) (name it, for example, "GoodWe"). Copy its **API Token**.
3. In the plugin settings, open *Canales push → Pushover*, enable it and paste the token and user key. Optionally set a device name (empty = all your devices) and a sound.
4. Use the *test notification* button on the settings page to check it.

Alert priorities:

| Alert | Pushover priority |
| --- | --- |
| Grid outage | `urgentPriority`: `1` (high, bypasses quiet hours, default) or `2` (emergency, repeats every `retry` seconds until acknowledged or until `expire` seconds pass; minimum retry 30 s, maximum expire 10800 s) |
| Grid restored, over-temperature | `0` (normal) |
| Temperature back to normal, test messages | `0`, or `-1` (no sound) when `quietDefault` is on |

### Dashboard and CSV

The dashboard is **off by default** since 1.4.0. Turn on *Panel web → Activar panel web* (`"web": { "enabled": true }`) and restart Homebridge.

Open `http://<homebridge-ip>:8582/`. The page accepts these URL options:

| Option | Values |
| --- | --- |
| `view` | `live`, `daily` |
| `mode` | `table`, `chart` |
| `compact` | `1` |
| `theme` | `dark`, `light` |

Example: `http://<homebridge-ip>:8582/?view=daily&mode=chart&compact=1`.

CSV export URL: `http://<homebridge-ip>:8582/export.csv?type=raw|daily|events&from=YYYY-MM-DD&to=YYYY-MM-DD&format=excel|std`.

**Security**

- By default the server only answers private addresses: RFC 1918 ranges, loopback and Tailscale's 100.64.0.0/10. Do not expose it to the internet.
- There is no login, so anyone on your network can read the data. Set `web.bind` to `127.0.0.1` to listen only on the Homebridge host.
- The test actions (`POST /api/test-alert`, `POST /api/test-homekit`) are only accepted from pages served by the same host (the dashboard or the Homebridge UI) under a local name or IP. A web page you visit elsewhere cannot trigger them through your browser.

### Rescuing gaps in the history

When the Homebridge host, the plugin or the inverter is offline, the history has a hole. The inverter keeps no history that can be read over the LAN, so the plugin can fill it, on demand, from:

1. **SEMS+ 1-minute curves** (solar, house, grid, battery, SOC), if your inverter uploads to GoodWe's SEMS+ cloud and you enter that account in *Rescate de datos → Cuenta SEMS+*. Readings come in as they are; local readings are never overwritten.
2. **SEMS+ daily totals**, for days the cloud has no curve for. Obviously wrong values (more than the plant could produce) are ignored.
3. **The inverter's lifetime PV counter**: the solar energy produced during the gap that the cloud does not explain is spread over the gap's daylight hours (06–21 h). This needs no account, but only recovers solar kWh, not the curve, consumption or grid figures.

Start it from the dashboard: *Rescatar datos* lists the gaps of the last 92 days, pick a date range (max 92 days) and press *Rescatar*. The settings page warns about unrescued gaps and links there. Running it again recomputes the same days instead of adding twice.

What was rescued is **marked**: shaded zone in the power chart, *Origen* column in the daily table (*SEMS+ curva*, *SEMS+ diario*, *Estimado*), a dot over the day in the daily chart, and an `origen` column in both CSV exports.

Notes: the SEMS+ API is the one GoodWe's web app uses; it is undocumented and may change. Accounts with two-step verification on login are not supported. The password is only used during a rescue and is sent to GoodWe hashed the same way their web app does it.

### Outage detection

The grid counts as down when the inverter reports off-grid mode, or when grid voltage drops below `voltageThreshold`. Both the outage and the restoration must hold for the debounce time before an alert is sent. The "restored" message includes how long the outage lasted.

## Credits

The register map follows the open-source [goodwe](https://github.com/marcelblijleven/goodwe) Python library (ES family). This project is not affiliated with GoodWe.

## License

MIT

---

## Español

Plugin de Homebridge que lee **localmente** los inversores híbridos **GoodWe ES/EM** por UDP (protocolo AA55, puerto 8899). No usa la nube (salvo el rescate opcional desde SEMS+) y no tiene dependencias.

### Qué incluye

- **Sensores HomeKit**
  - Potencias en W: solar, consumo de la casa, importación y exportación de red.
  - Batería (SOC) y temperaturas del inversor y la batería.
  - Acumulados del día en kWh: generación, consumo, importación, exportación, carga y descarga de batería.
- **Historial en SQLite** con intervalo y retención configurables, más un resumen diario que se conserva siempre. La base de datos queda siempre en `goodwe-es-data/goodwe.db` dentro del directorio de Homebridge (la opción `dbPath` se eliminó en 1.3.2 y se ignora).
- **Panel web en la red local** (puerto 8582), con vistas actual y diaria, en tabla o gráfico. Desde 1.4.0 viene **desactivado**: actívalo en *Panel web → Activar panel web* y reinicia Homebridge. Lo necesitan también la exportación CSV y los botones de prueba de la página de ajustes. No tiene contraseña: si quieres que solo responda en el propio servidor, usa `bind: 127.0.0.1`. Las acciones de prueba solo se aceptan desde el mismo panel o desde la interfaz de Homebridge.
- **Exportación CSV** por rango de fechas, sin límite de filas.
- **Rescate manual de huecos del historial** (Homebridge, el plugin o el inversor sin conexión). El inversor no guarda historial legible por la red, así que el plugin, cuando tú lo pides desde el panel (*Rescatar datos*), usa en este orden: las curvas por minuto de la nube **SEMS+** de GoodWe (opcional, con tu cuenta en *Rescate de datos → Cuenta SEMS+*), los totales diarios de SEMS+ y el contador de energía solar del inversor (solo kWh solares, repartidos por horas de sol). Lo rescatado queda **marcado** en el gráfico, en la tabla diaria (columna *Origen*: SEMS+ curva, SEMS+ diario, Estimado) y en el CSV (columna `origen`). Repetir el rescate recalcula, no suma dos veces.
- **Alertas**
  - Cubren corte de luz (y su regreso) y temperatura alta.
  - Se reciben por sensores de contacto en la app Casa, y opcionalmente por Pushover, ntfy, Telegram o un webhook.

Requiere **Node.js 22.13 o superior**. Instálalo buscando «GoodWe ES» en la pestaña *Plugins* de Homebridge y configúralo desde su página de ajustes; solo es obligatoria la IP del inversor. Los tokens (Pushover, Telegram, ntfy, webhook) se ingresan en la configuración de Homebridge y nunca se guardan en el código.

#### Pushover

1. Instala la app Pushover en el teléfono e inicia sesión. Tu **User Key** aparece en la página principal de [pushover.net](https://pushover.net).
2. Crea una aplicación en [pushover.net/apps/build](https://pushover.net/apps/build) (por ejemplo, «GoodWe») y copia su **API Token**.
3. En los ajustes del plugin, abre *Canales push → Pushover*, actívalo y pega el token y la user key. Opcionalmente indica un dispositivo (vacío = todos) y un sonido.
4. Prueba con el botón de notificación de prueba de la página de ajustes.

Prioridades: el corte de luz usa prioridad **alta** (1, suena aunque haya horario silencioso) o **emergencia** (2, se repite cada `retry` segundos hasta que la confirmes o pasen `expire` segundos). El regreso de la luz y la temperatura alta usan prioridad normal (0). La temperatura normalizada y las pruebas usan 0, o −1 (sin sonido) si activas «Avisos menores sin sonido».

Los sensores de energía aparecen como sensores de luz: el número que muestran es el valor en W o kWh, aunque la unidad diga «lux». Para verlos en el inicio de Homebridge, agrega el widget **Accesorios** y elige los sensores del GoodWe.
