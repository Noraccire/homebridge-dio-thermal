'use strict';

// Talks to the old Chacon DiO home box (model 1208A) through its web API.
// Used by the plugin (index.js) and by the settings page (homebridge-ui/server.js).
//
// The box's small web server handles one request at a time and does not work with
// Node's built-in fetch: it needs the exact header spelling ("Content-Type") and a
// closed connection. So this uses Node's http module.

const http = require('http');

class DioClient {
  constructor(host, timeoutMs = 8000) {
    if (!host) throw new Error('No DiO box address set');
    const [hostname, port] = String(host).trim().split(':');
    this.hostname = hostname;
    this.port = port ? Number(port) : 80;
    this.timeoutMs = timeoutMs;
    this.token = null;
    this.queue = Promise.resolve();
  }

  post(params, token) {
    const body = new URLSearchParams(params).toString();
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: this.hostname,
        port: this.port,
        path: '/cgi-bin/api.cgi',
        method: 'POST',
        agent: false,
        timeout: this.timeoutMs,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
          'X-Token': token || '0000000000000000',
          'Connection': 'close',
        },
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            resolve({ json: JSON.parse(data), headerToken: res.headers['x-token'] || null });
          } catch (e) {
            reject(new Error(`Unexpected answer from DiO box: ${data.slice(0, 80)}`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('DiO box did not answer in time')));
      req.on('error', reject);
      req.end(body);
    });
  }

  async getToken() {
    const { headerToken } = await this.post({ do: 'webappinit', level: 'setup' });
    if (!headerToken || /^0+$/.test(headerToken)) {
      throw new Error('DiO box did not return a token');
    }
    this.token = headerToken.trim();
  }

  async callNow(params) {
    if (!this.token) await this.getToken();
    let { json } = await this.post(params, this.token);
    if (json.error !== 0) {
      // Token may have changed (for example after a reboot of the box): retry once.
      await this.getToken();
      ({ json } = await this.post(params, this.token));
    }
    if (json.error !== 0) {
      throw new Error(`DiO box error ${json.error}: ${json.message}`);
    }
    return json.data;
  }

  // One request at a time, because the box cannot handle more.
  call(params) {
    const run = this.queue.then(() => this.callNow(params));
    this.queue = run.catch(() => {});
    return run;
  }

  // ---- thermostat ----

  getThermalStatus(id = 0) {
    return this.call({ id: String(id), do: 'getthermalstatus', level: 'front' });
  }

  // timeout: end of a holiday as a Unix time in seconds (0 for other modes);
  // the box also wants the seconds remaining until then (m_delay).
  setThermalParam(id, mode, target, timeout = 0) {
    const delay = timeout ? Math.max(0, timeout - Math.floor(Date.now() / 1000)) : 0;
    return this.call({
      id: String(id),
      mode: String(mode),
      t_target: String(target),
      m_timeout: String(timeout),
      m_delay: String(delay),
      do: 'setthermalparam',
      level: 'front',
    });
  }

  async getThermal(id = 0) {
    const data = await this.call({ id: String(id), do: 'getthermal', level: 'setup' });
    return data.thermal;
  }

  // Saves the whole thermostat: name, sensor, heaters and the weekly plan.
  // `thermal` has the same shape as getThermal() returns; plans = [[day, "HH:MM", temp], ...].
  saveThermal(thermal) {
    const plans = thermal.plans.map(([day, time, temp]) => `${day},${time},${temp}`).join(';');
    return this.call({
      id: String(thermal.id),
      name: String(thermal.name),
      type: String(thermal.type),
      sensor: String(thermal.sensor),
      delay: String(thermal.delay),
      adjust: String(Number(thermal.adjust) || 0),
      receivers: (thermal.receivers || []).join(','),
      plans,
      do: 'savethermal',
      level: 'setup',
    });
  }

  // ---- mode temperatures (Heating page of the box) ----

  getConfig() {
    return this.call({ group: 'heating', do: 'getconfig', level: 'setup' });
  }

  setConfig(c) {
    return this.call({
      h_holiday: String(c.h_holiday),
      h_eco: String(c.h_eco),
      h_comfort: String(c.h_comfort),
      c_holiday: String(c.c_holiday),
      c_eco: String(c.c_eco),
      c_comfort: String(c.c_comfort),
      do: 'setconfig',
      level: 'setup',
    });
  }
}

module.exports = { DioClient };
