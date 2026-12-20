// Server side of the plugin's settings page (runs only while the settings window is open).
// Reads and writes the DiO box's weekly schedule and mode temperatures.

import { createRequire } from 'module';
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

const require = createRequire(import.meta.url);
const { DioClient } = require('../lib/dio.js');

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

class DioUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.clients = new Map();

    this.onRequest('/thermal', (p) => this.wrap(() => this.client(p).getThermal(this.id(p))));
    this.onRequest('/thermal/save', (p) => this.wrap(() => this.saveSchedule(p)));
    this.onRequest('/config', (p) => this.wrap(() => this.client(p).getConfig()));
    this.onRequest('/config/save', (p) => this.wrap(() => this.saveConfig(p)));

    this.ready();
  }

  client(p) {
    const host = String((p && p.host) || '').trim();
    if (!host) throw new RequestError('Enter the IP address of your DiO box and save the settings first.');
    if (!this.clients.has(host)) this.clients.set(host, new DioClient(host));
    return this.clients.get(host);
  }

  id(p) {
    const id = Number(p && p.thermalId);
    return Number.isInteger(id) && id >= 0 ? id : 0;
  }

  async wrap(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof RequestError) throw err;
      throw new RequestError(err.message || String(err));
    }
  }

  // Replaces only the weekly plan; name, sensor and heaters are read fresh from the box
  // so that nothing else about the thermostat changes.
  async saveSchedule(p) {
    const dio = this.client(p);
    const plans = this.checkPlans(p.plans);
    const thermal = await dio.getThermal(this.id(p));
    thermal.plans = plans;
    await dio.saveThermal(thermal);
    return dio.getThermal(this.id(p));
  }

  checkPlans(plans) {
    if (!Array.isArray(plans) || plans.length !== 28) {
      throw new RequestError('The schedule must have 4 switch points for each of the 7 days.');
    }
    const byDay = [[], [], [], [], [], [], []];
    for (const row of plans) {
      const [day, time, temp] = row || [];
      const t = Number(temp);
      if (!Number.isInteger(day) || day < 0 || day > 6) throw new RequestError(`Invalid day: ${day}`);
      if (!TIME.test(time)) throw new RequestError(`Invalid time "${time}" (use HH:MM)`);
      if (!Number.isInteger(t) || t < 5 || t > 30) throw new RequestError(`Invalid temperature ${temp} (whole degrees, 5–30)`);
      byDay[day].push([day, time, t]);
    }
    for (const rows of byDay) {
      if (rows.length !== 4) throw new RequestError('Each day needs exactly 4 switch points (P1–P4).');
      for (let i = 1; i < 4; i += 1) {
        if (rows[i][1] <= rows[i - 1][1]) {
          throw new RequestError('Within a day, P1 to P4 must be in time order (like the box requires).');
        }
      }
    }
    return byDay.flat();
  }

  async saveConfig(p) {
    const dio = this.client(p);
    const c = p.config || {};
    const keys = ['h_holiday', 'h_eco', 'h_comfort', 'c_holiday', 'c_eco', 'c_comfort'];
    const out = {};
    for (const k of keys) {
      const v = Number(c[k]);
      if (!Number.isInteger(v) || v < 5 || v > 30) throw new RequestError(`Invalid temperature for ${k} (whole degrees, 5–30)`);
      out[k] = v;
    }
    await dio.setConfig(out);
    return out;
  }
}

(() => new DioUiServer())();
