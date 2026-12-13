'use strict';
// Manual "rescue" of history gaps (plugin or Homebridge host offline, inverter
// unreachable). The inverter exposes no readable history over AA55, so data
// comes from, in order of preference:
//   1. SEMS+ 1-minute curves  -> readings with source = 'sems'
//   2. SEMS+ daily totals     -> daily kWh topped up to the cloud's figure
//   3. the inverter's lifetime PV counter (e_total) across the gap
//      -> the unexplained PV energy, spread over the gap's daylight hours
// Every day touched gets daily.rescue = JSON { src, added, created, at } so the
// dashboard and CSV can mark it, and so a second run first undoes the previous
// one: running the rescue again never double counts.
const { dayKey, dayStart, MAX_INTEGRATION_GAP_S } = require('./storage');
const { SemsPlusClient } = require('./sems');

const MIN_GAP_S = 600;
const MAX_RANGE_DAYS = 92;
const SEMS_PAUSE_MS = 1500;
const DAYLIGHT_HOURS = [6, 21];
const MIN_KWH = 0.05;
const DEFAULT_MAX_DAY_KWH = 500;
const ENERGY = { pv: 'pv_kwh', load: 'load_kwh', import: 'import_kwh', export: 'export_kwh', charge: 'charge_kwh', discharge: 'discharge_kwh' };
const DAILY_DEFAULTS = {
  pv_kwh: null, load_kwh: null, import_kwh: null, export_kwh: null, charge_kwh: null, discharge_kwh: null,
  max_pv_w: null, max_load_w: null, max_temp_inverter: null, max_temp_battery: null, min_soc: null, max_soc: null,
  outage_s: 0, samples: 0, e_total_start: null, e_load_total_start: null, updated_at: 0,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round3 = (v) => Math.round(v * 1000) / 1000;

function nextDayKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + 1));
}

// Local day keys overlapping [fromTs, toTs].
function daysCovering(fromTs, toTs) {
  const out = [];
  for (let k = dayKey(new Date(fromTs * 1000)); dayStart(k) <= toTs; k = nextDayKey(k)) {
    out.push(k);
  }
  return out;
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

// Seconds of [from, to] that fall in the day's daylight window.
function daylightSeconds(day, from, to) {
  const s = dayStart(day);
  const [h0, h1] = DAYLIGHT_HOURS;
  return overlap(from, to, s + h0 * 3600, s + h1 * 3600);
}

class Rescuer {
  constructor({ storage, recorder, sems = {}, rawInterval = 60, log = console }) {
    this.storage = storage;
    this.recorder = recorder;
    this.semsCfg = sems;
    this.rawInterval = rawInterval;
    this.log = log;
    this.running = false;
    this.last = null; // { startedAt, finishedAt, from, to, log: [], result, error }
  }

  get db() {
    return this.storage.db;
  }

  minGap() {
    return Math.max(MIN_GAP_S, 3 * this.rawInterval);
  }

  // Holes in the locally read data (rescued readings do not close them, so the
  // rescue can always be recomputed). Each gap carries the local readings on
  // both sides, with the inverter counters.
  findGaps(fromTs, toTs) {
    const before = this.db.prepare(
      'SELECT ts, e_total, e_day FROM readings WHERE source IS NULL AND ts < ? ORDER BY ts DESC LIMIT 1').get(fromTs);
    const rows = this.db.prepare(
      'SELECT ts, e_total, e_day FROM readings WHERE source IS NULL AND ts >= ? AND ts < ? ORDER BY ts').iterate(fromTs, toTs);
    const gaps = [];
    let prev = before;
    for (const r of rows) {
      if (prev && r.ts - prev.ts > this.minGap()) {
        gaps.push({ start: prev.ts, end: r.ts, before: { ...prev }, after: { ...r } });
      }
      prev = r;
    }
    return gaps;
  }

  // For the dashboard: gaps in the last `days` days and how much is rescued.
  listGaps(days = 31) {
    const now = Math.floor(Date.now() / 1000);
    const gaps = this.findGaps(now - Math.min(MAX_RANGE_DAYS * 4, Math.max(1, days)) * 86400, now + 1);
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE source = 'sems' AND ts > ? AND ts < ?");
    const daily = this.db.prepare('SELECT rescue FROM daily WHERE day = ?');
    return gaps.reverse().map((g) => {
      const dayList = daysCovering(g.start, g.end);
      const rescued = new Set();
      for (const d of dayList) {
        const r = daily.get(d);
        try {
          for (const s of JSON.parse(r?.rescue || 'null')?.src ?? []) {
            rescued.add(s);
          }
        } catch {
          // ignore malformed marker
        }
      }
      return {
        start: g.start,
        end: g.end,
        seconds: g.end - g.start,
        from: dayList[0],
        to: dayList[dayList.length - 1],
        semsMinutes: Number(count.get(g.start, g.end).n),
        rescued: [...rescued],
      };
    });
  }

  status() {
    return { running: this.running, semsConfigured: !!(this.semsCfg.enabled && this.semsCfg.account && this.semsCfg.password), last: this.last };
  }

  // Starts a rescue in the background; returns immediately.
  start(range) {
    if (this.running) {
      return { started: false, message: 'Ya hay un rescate en curso.' };
    }
    const job = { startedAt: Math.floor(Date.now() / 1000), from: range.from, to: range.to, log: [], result: null, error: null };
    this.last = job;
    this.running = true;
    this.run(range, (line) => {
      job.log.push(line);
      this.log.info(`Rescue: ${line}`);
    }).then((result) => {
      job.result = result;
    }).catch((err) => {
      job.error = err.message;
      this.log.warn(`Rescue failed: ${err.message}`);
    }).finally(() => {
      job.finishedAt = Math.floor(Date.now() / 1000);
      this.running = false;
    });
    return { started: true };
  }

  async run({ from, to }, progress = () => {}, now = Date.now()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) {
      throw new Error('Rango de fechas inválido.');
    }
    if ((dayStart(to) - dayStart(from)) / 86400 + 1 > MAX_RANGE_DAYS) {
      throw new Error(`El rango máximo es de ${MAX_RANGE_DAYS} días por rescate.`);
    }
    const fromTs = dayStart(from);
    const toTs = Math.min(dayStart(nextDayKey(to)), Math.floor(now / 1000));
    const gaps = this.findGaps(fromTs, toTs);
    if (!gaps.length) {
      progress('No hay huecos en ese rango.');
      return { gaps: 0, days: 0, semsMinutes: 0 };
    }
    progress(`${gaps.length} hueco(s) encontrados.`);
    const days = [...new Set(gaps.flatMap((g) => daysCovering(g.start, g.end)))].sort();
    const inGap = (ts) => gaps.some((g) => ts > g.start && ts < g.end);

    // 1. SEMS+ (optional): curves and daily totals.
    let station;
    let totals = new Map();
    let semsMinutes = 0;
    let semsError = null;
    if (this.semsCfg.enabled) {
      try {
        const client = new SemsPlusClient({ ...this.semsCfg, log: this.log });
        progress('Conectando con SEMS+…');
        await client.login();
        station = await client.station();
        progress(`Planta SEMS+: ${station.name || station.id}.`);
        // Daily totals first: days the cloud has nothing for need no curve request.
        totals = await client.dailyTotals(station, days[0], days[days.length - 1]);
        progress(`Totales diarios de SEMS+: ${[...totals.values()].filter((x) => x.pv > 0 || x.load > 0).length} día(s) con datos.`);
        const todayKey = dayKey(new Date(now));
        let failed = 0;
        for (const day of days) {
          const st = totals.get(day);
          // Gap edges always get a request: a partial day can have a curve but no total.
          const edge = gaps.some((g) => dayKey(new Date(g.start * 1000)) === day || dayKey(new Date(g.end * 1000)) === day);
          if (!edge && day !== todayKey && (!st || Object.values(st).every((v) => !v))) {
            progress(`${day}: SEMS+ no tiene datos de ese día.`);
            continue;
          }
          let points;
          try {
            points = (await client.dayCurve(station, day)).filter((p) => inGap(p.ts));
          } catch (err) {
            progress(`${day}: no se pudo descargar la curva (${err.message})`);
            if (++failed >= 3) {
              throw new Error('demasiados errores seguidos al descargar curvas.');
            }
            await sleep(SEMS_PAUSE_MS);
            continue;
          }
          failed = 0;
          let kept = 0;
          let last = 0;
          for (const p of points) {
            if (p.ts - last < this.rawInterval) {
              continue;
            }
            last = p.ts;
            kept += this.storage.addRescuedReading(p.ts, p, 'sems');
          }
          semsMinutes += points.length;
          progress(`${day}: ${points.length ? `${points.length} min de curva en SEMS+` : 'sin curva en SEMS+'}` +
            `${kept ? ` (${kept} lecturas nuevas)` : ''}.`);
          await sleep(SEMS_PAUSE_MS);
        }

      } catch (err) {
        semsError = err.message;
        progress(`SEMS+: ${err.message} Sigo con los contadores del inversor.`);
      }
    } else {
      progress('SEMS+ no está configurado: solo uso los contadores del inversor.');
    }

    // 2. Recompute every affected day from scratch (synchronously, so the
    // recorder cannot write in between).
    this.recorder?.flushDaily();
    const maxDay = station?.installedKw ? station.installedKw * 24 : DEFAULT_MAX_DAY_KWH;
    for (const g of gaps) {
      this.describeGap(g);
    }
    const plan = new Map();
    for (const day of days) {
      plan.set(day, this.dayPlan(day, gaps, totals.get(day), maxDay));
    }
    for (const g of gaps) {
      this.applyCounters(g, plan, maxDay, progress);
    }
    let changed = 0;
    for (const [day, p] of plan) {
      changed += this.writeDay(day, p);
    }
    this.recorder?.reloadToday();

    const summary = `${gaps.length} hueco(s), ${days.length} día(s) revisados, ${semsMinutes} min de curva SEMS+` +
      `${semsError ? ` (SEMS+ falló: ${semsError})` : ''}.`;
    this.storage.addEvent('rescue', `Rescate de datos ${from} a ${to}: ${summary}`);
    progress(`Listo: ${summary}`);
    return { gaps: gaps.length, days: days.length, changedDays: changed, semsMinutes, semsError };
  }

  // The day's PV comes from the inverter's lifetime counter (e_total at the
  // day's last reading minus e_total_start), so PV inside a gap is already
  // counted when the gap starts and ends on the same day, and on a gap's last
  // day from midnight to reconnection when the recorder started that day from
  // the inverter's own day counter (e_total_start = e_total - e_day).
  describeGap(g) {
    g.startDay = dayKey(new Date(g.start * 1000));
    g.endDay = dayKey(new Date(g.end * 1000));
    g.sameDay = g.startDay === g.endDay;
    const endRow = g.sameDay ? null : this.storage.getDaily(g.endDay);
    const e1 = g.after.e_total;
    g.endPart = endRow && typeof endRow.e_total_start === 'number' && typeof e1 === 'number' && endRow.e_total_start < e1
      ? e1 - endRow.e_total_start : 0;
  }

  // Whether curve PV at this point of gap g is missing from the day's counter-based PV.
  pvMissing(g, day) {
    return !!g && !g.sameDay && !(day === g.endDay && g.endPart > 0);
  }

  // Base row (previous rescue undone) plus what the SEMS+ curve and daily totals add.
  dayPlan(day, gaps, stats, maxDay) {
    const row = this.storage.getDaily(day);
    let prev = null;
    try {
      prev = JSON.parse(row?.rescue || 'null');
    } catch {
      prev = null;
    }
    const base = row ? { ...row } : null;
    if (base && prev?.added) {
      for (const [k, col] of Object.entries(ENERGY)) {
        if (prev.added[k] && base[col] !== null) {
          const v = base[col] - prev.added[k];
          // A value that only existed because of the rescue goes back to "unknown".
          base[col] = prev.created && v < 0.0005 ? null : Math.max(0, v);
        }
      }
    }
    const added = Object.fromEntries(Object.keys(ENERGY).map((k) => [k, 0]));
    const src = new Set();
    const extremes = {};
    const s0 = dayStart(day);
    const s1 = dayStart(nextDayKey(day));

    // Curve: integrate only intervals with a rescued end; intervals between two
    // local readings were already counted by the recorder.
    const rows = this.db.prepare(
      'SELECT ts, ppv, house, pgrid, pbattery, soc, source FROM readings WHERE ts >= ? AND ts < ? ORDER BY ts').all(s0, s1);
    let covered = 0;
    const pvByGap = new Map();
    for (let i = 0; i < rows.length; i++) {
      const b = rows[i];
      if (b.source === 'sems') {
        extremes.max_pv_w = Math.max(extremes.max_pv_w ?? 0, b.ppv);
        extremes.max_load_w = Math.max(extremes.max_load_w ?? 0, b.house);
        if (b.soc !== null) {
          extremes.min_soc = Math.min(extremes.min_soc ?? 100, b.soc);
          extremes.max_soc = Math.max(extremes.max_soc ?? 0, b.soc);
        }
      }
      if (i === 0) {
        continue;
      }
      const a = rows[i - 1];
      const dt = b.ts - a.ts;
      if ((a.source !== 'sems' && b.source !== 'sems') || dt <= 0 || dt > MAX_INTEGRATION_GAP_S) {
        continue;
      }
      const kwh = (x, y) => ((x + y) / 2) * dt / 3600000;
      const g = gaps.find((x) => a.ts >= x.start && b.ts <= x.end);
      if (this.pvMissing(g, day)) {
        added.pv += kwh(a.ppv, b.ppv);
        pvByGap.set(g, (pvByGap.get(g) ?? 0) + kwh(a.ppv, b.ppv));
      }
      added.load += kwh(a.house, b.house);
      added.import += kwh(Math.max(0, -a.pgrid), Math.max(0, -b.pgrid));
      added.export += kwh(Math.max(0, a.pgrid), Math.max(0, b.pgrid));
      added.charge += kwh(Math.max(0, -a.pbattery), Math.max(0, -b.pbattery));
      added.discharge += kwh(Math.max(0, a.pbattery), Math.max(0, b.pbattery));
      covered += dt;
    }
    if (covered) {
      src.add('sems-curve');
    }

    // Daily totals: only when the curve covers less than half of the hole.
    const gapSeconds = gaps.reduce((n, g) => n + overlap(g.start, g.end, s0, s1), 0);
    const curveOk = gapSeconds > 0 && covered / gapSeconds >= 0.5;
    const topup = Object.fromEntries(Object.keys(ENERGY).map((k) => [k, 0]));
    if (stats && !curveOk) {
      for (const [k, col] of Object.entries(ENERGY)) {
        const v = stats[k];
        if (!(v >= 0 && v <= maxDay)) {
          continue; // missing or absurd (the cloud sometimes reports lifetime counters)
        }
        const have = (base?.[col] ?? 0) + added[k];
        if (v - have > MIN_KWH) {
          topup[k] = v - have;
          added[k] += topup[k];
          src.add('sems-daily');
        }
      }
    }
    return { base, prev, added, src, extremes, curveOk, topupPv: topup.pv, pvByGap, created: !row || !!prev?.created };
  }

  // PV the lifetime counter says was produced during the gap but no other source
  // explains, spread over the gap's daylight hours on days without cloud data.
  applyCounters(g, plan, maxDay, progress) {
    const e0 = g.before.e_total;
    const e1 = g.after.e_total;
    const { startDay, endDay, endPart } = g;
    if (typeof e0 !== 'number' || typeof e1 !== 'number' || g.sameDay) {
      return; // same day: the day's PV already comes from the counter
    }
    const days = daysCovering(g.start, g.end);
    const total = e1 - e0;
    if (!(total >= 0) || total > maxDay * days.length) {
      progress(`Contadores del inversor incoherentes en el hueco ${startDay} → ${endDay}; no estimo.`);
      return;
    }
    let explained = 0;
    for (const d of days) {
      const p = plan.get(d);
      explained += (p.pvByGap.get(g) ?? 0) + p.topupPv;
    }
    // The end day's own counter may already cover midnight to reconnection.
    explained += endPart;
    const rest = total - explained;
    if (rest <= MIN_KWH) {
      return;
    }
    const weights = days.map((d) => {
      const p = plan.get(d);
      if (p.curveOk || p.topupPv > 0 || (d === endDay && endPart > 0)) {
        return 0;
      }
      return daylightSeconds(d, g.start, g.end);
    });
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!sum) {
      return;
    }
    days.forEach((d, i) => {
      if (weights[i]) {
        const p = plan.get(d);
        p.added.pv += rest * weights[i] / sum;
        p.src.add('counters');
      }
    });
    progress(`Contador del inversor: ${round3(rest)} kWh solares sin curva entre ${startDay} y ${endDay}, repartidos por horas de sol.`);
  }

  // Returns 1 if the day's row changed.
  writeDay(day, p) {
    const { base, prev, added, src, extremes } = p;
    if (!src.size) {
      if (!prev) {
        return 0;
      }
      if (prev.created) {
        this.db.prepare('DELETE FROM daily WHERE day = ?').run(day);
        return 1;
      }
      this.storage.upsertDaily({ ...DAILY_DEFAULTS, ...base, day });
      this.db.prepare('UPDATE daily SET rescue = NULL WHERE day = ?').run(day);
      return 1;
    }
    const row = { ...DAILY_DEFAULTS, ...(base ?? {}), day };
    const addedOut = {};
    for (const [k, col] of Object.entries(ENERGY)) {
      if (added[k] > 0) {
        row[col] = round3((row[col] ?? 0) + added[k]);
        addedOut[k] = round3(added[k]);
      }
    }
    for (const [col, v] of Object.entries(extremes)) {
      const keepMax = col.startsWith('max');
      row[col] = row[col] === null || row[col] === undefined ? v : (keepMax ? Math.max(row[col], v) : Math.min(row[col], v));
    }
    row.updated_at = Math.floor(Date.now() / 1000);
    this.storage.upsertDaily(row);
    const marker = { src: [...src], added: addedOut, created: p.created, at: row.updated_at };
    this.db.prepare('UPDATE daily SET rescue = ? WHERE day = ?').run(JSON.stringify(marker), day);
    return 1;
  }
}

module.exports = { Rescuer, MAX_RANGE_DAYS };
