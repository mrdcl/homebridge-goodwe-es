'use strict';
// Minimal client for GoodWe's SEMS+ cloud (semsplus.goodwe.com), used only by the
// manual data rescue. The inverter keeps no history that can be read over the
// LAN; SEMS+ keeps 1-minute power curves and daily totals for plants whose
// Wi-Fi/LAN module uploads to it. This is the API the SEMS+ web app uses; it is
// undocumented and may change. Only node:crypto and global fetch.
const crypto = require('node:crypto');

const LOGIN_URL = 'https://semsplus.goodwe.com/web/sems/sems-user/api/v1/auth/cross-login';
const OK_CODES = new Set(['00000', '0', 0]);
// Codes the web app treats as "session expired, log in again".
const AUTH_CODES = new Set(['C0602', 'C0607', 'A0301', 100002, '100002']);
const REQUEST_TIMEOUT_MS = 45000;
// SEMS+ answers HTTP 429 when called too often: wait and retry.
const RATE_LIMIT_RETRIES = 5;
const RATE_LIMIT_WAIT_MS = 10000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CURVE_ITEMS = ['pSystem', 'pConsum', 'pBat', 'pGrid', 'soc'];
const DAILY_ITEMS = ['proSystemTotalStats', 'proConsumStats', 'proPurchaseStats', 'proGridStats',
  'proCharStats', 'proDischarStats'];

class SemsError extends Error {}

// Offset of `zone` from UTC at `date`, in minutes (Santiago in summer: -180).
function zoneOffsetMinutes(zone, date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

// 'YYYY-MM-DD HH:mm:ss' wall time in `zone` -> unix seconds.
function zonedToEpoch(text, zone) {
  const [d, t = '00:00:00'] = text.trim().split(/[ T]/);
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi, s = 0] = t.split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, da, h, mi, s);
  let ts = wall - zoneOffsetMinutes(zone, new Date(wall)) * 60000;
  const fixed = wall - zoneOffsetMinutes(zone, new Date(ts)) * 60000; // across DST changes
  ts = fixed;
  return Math.floor(ts / 1000);
}

const kwToW = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 1000));

class SemsPlusClient {
  constructor({ account, password, stationId, log = console, fetchImpl = globalThis.fetch, loginUrl = LOGIN_URL }) {
    if (!account || !password) {
      throw new SemsError('Faltan el correo y la clave de SEMS+ en la configuración (Rescate de datos).');
    }
    this.account = account;
    this.password = password;
    this.stationId = stationId || '';
    this.log = log;
    this.fetch = fetchImpl;
    this.loginUrl = loginUrl;
    this.token = undefined;
    this.api = undefined;
  }

  tokenHeader(token) {
    return JSON.stringify(token ?? { uid: '', timestamp: 0, token: '', client: 'semsPlusWeb', version: '', language: 'en' });
  }

  async request(url, body, token) {
    for (let attempt = 0; ; attempt++) {
      const res = await this.send(url, body, token);
      if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES) {
        return this.parse(res);
      }
      const after = Number(res.headers.get('retry-after'));
      const wait = after > 0 && after < 300 ? after * 1000 : RATE_LIMIT_WAIT_MS * (attempt + 1);
      this.log.debug?.(`SEMS+ rate limit, retrying in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    }
  }

  async send(url, body, token) {
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', currentLang: 'en', token: this.tokenHeader(token) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SemsError(`SEMS+ no responde (${err.name === 'TimeoutError' ? 'tiempo de espera agotado' : err.message}).`);
    }
    return res;
  }

  async parse(res) {
    if (res.status === 429) {
      throw new SemsError('SEMS+ rechaza las consultas por exceso de peticiones (HTTP 429); prueba más tarde.');
    }
    if (!res.ok) {
      throw new SemsError(`SEMS+ respondió HTTP ${res.status}.`);
    }
    try {
      return await res.json();
    } catch {
      throw new SemsError('SEMS+ devolvió una respuesta que no es JSON.');
    }
  }

  async login() {
    // The web app sends base64(md5(password)), never the password itself.
    const md5 = crypto.createHash('md5').update(this.password, 'utf8').digest('hex');
    const j = await this.request(this.loginUrl, {
      account: this.account,
      pwd: Buffer.from(md5).toString('base64'),
      agreement: 1,
      isLocal: false,
      isChinese: false,
    });
    if (!OK_CODES.has(j.code) || !j.data) {
      throw new SemsError(`No se pudo iniciar sesión en SEMS+: ${j.description || j.msg || j.code}.`);
    }
    if (j.data.mfaRequired) {
      throw new SemsError('La cuenta SEMS+ pide verificación en dos pasos; el rescate no puede usarla.');
    }
    if (!j.data.api || !j.data.token) {
      throw new SemsError('SEMS+ no devolvió un token de sesión.');
    }
    this.token = j.data;
    this.api = String(j.data.api).replace(/\/+$/, '');
  }

  async call(path, body) {
    if (!this.token) {
      await this.login();
    }
    let j = await this.request(`${this.api}/${path}`, body, this.token);
    if (AUTH_CODES.has(j.code)) {
      await this.login();
      j = await this.request(`${this.api}/${path}`, body, this.token);
    }
    if (!OK_CODES.has(j.code)) {
      throw new SemsError(`SEMS+ ${path}: ${j.description || j.msg || j.code}.`);
    }
    return j.data;
  }

  // The configured plant, or the account's first one.
  async station() {
    const data = await this.call('sems-plant/api/stations/simple-query', { current: 1, size: 50 });
    const list = data?.dataList ?? [];
    const st = this.stationId ? list.find((s) => s.id === this.stationId) ?? { id: this.stationId } : list[0];
    if (!st) {
      throw new SemsError('La cuenta SEMS+ no tiene plantas.');
    }
    return {
      id: st.id,
      name: st.name ?? '',
      zone: st.zoneId || Intl.DateTimeFormat().resolvedOptions().timeZone,
      installedKw: Number(st.installedPower) || 0,
      count: list.length,
    };
  }

  // 1-minute curve for one local day: [{ ts, ppv, house, pgrid, pbattery, soc }] (W, %).
  // Sign conventions match the plugin: pgrid + = export, pbattery + = discharge.
  async dayCurve(station, day) {
    const noon = new Date(zonedToEpoch(`${day} 12:00:00`, station.zone) * 1000);
    const data = await this.call('sems-plant/api/v1/hems/power/statisticsAndPreV2', {
      stationId: station.id,
      items: CURVE_ITEMS,
      timeScale: 1,
      // The web app sends Date#getTimezoneOffset() in hours (UTC-3 -> 3).
      timeZone: -zoneOffsetMinutes(station.zone, noon) / 60,
      startTime: `${day} 00:00:00`,
      endTime: `${day} 23:59:59`,
    });
    const series = Object.fromEntries((data?.dataList ?? []).map((x) => [x.item, x.powerData ?? []]));
    const points = new Map();
    const put = (item, key, conv) => {
      for (const p of series[item] ?? []) {
        if (p.power === null || p.power === undefined || p.isCE) {
          continue;
        }
        const ts = zonedToEpoch(p.tp, station.zone);
        const row = points.get(ts) ?? { ts };
        row[key] = conv(p.power);
        points.set(ts, row);
      }
    };
    put('pSystem', 'ppv', kwToW);
    put('pConsum', 'house', kwToW);
    put('pGrid', 'pgrid', kwToW);
    put('pBat', 'pbattery', kwToW);
    put('soc', 'soc', (v) => Math.round(Number(v)));
    // A point is usable only with the four power values.
    return [...points.values()]
      .filter((r) => [r.ppv, r.house, r.pgrid, r.pbattery].every((v) => typeof v === 'number'))
      .sort((a, b) => a.ts - b.ts);
  }

  // Daily totals (kWh) between two local days, inclusive:
  // Map day -> { pv, load, import, export, charge, discharge }.
  async dailyTotals(station, fromDay, toDay) {
    const data = await this.call('sems-plant/api/stations/statistics', {
      stationId: station.id,
      isReport: false,
      items: DAILY_ITEMS,
      dimension: 'day',
      startTime: `${fromDay} 00:00:00`,
      endTime: `${toDay} 23:59:59`,
    });
    const names = {
      proSystemTotalStats: 'pv', proConsumStats: 'load', proPurchaseStats: 'import',
      proGridStats: 'export', proCharStats: 'charge', proDischarStats: 'discharge',
    };
    const out = new Map();
    for (const item of data?.dataList ?? []) {
      const key = names[item.item];
      if (!key) {
        continue;
      }
      for (const s of item.statisticsList ?? []) {
        const v = Number(s.val);
        if (!Number.isFinite(v)) {
          continue;
        }
        const row = out.get(s.date) ?? {};
        row[key] = v;
        out.set(s.date, row);
      }
    }
    return out;
  }
}

module.exports = { SemsPlusClient, SemsError, zonedToEpoch, zoneOffsetMinutes };
