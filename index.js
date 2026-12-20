'use strict';

const http = require('http');

// Homebridge plugin for the old DiO / Chacon home box (model 1208A, firmware 2.4.3).
// Version 0.2: thermostat in Apple Home. Shows room temperature and target;
// Off / Heat (manual, whole degrees) / Auto (the box's own schedule) can be set.

const PLUGIN_NAME = 'homebridge-dio-thermal';
const PLATFORM_NAME = 'DioThermal';

// Modes of the box's thermostat, recorded from its Thermostat page.
const MODE = { OFF: 0, FROST: 1, ECO: 2, COMFORT: 3, SCHEDULE: 4, MANUAL: 6 };
const MODE_NAME = { 0: 'off', 1: 'frost protection', 2: 'eco', 3: 'comfort', 4: 'schedule', 6: 'manual' };

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, DioThermalPlatform);
};

class DioThermalPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.api = api;
    this.config = config || {};
    this.host = (this.config.host || '').trim();
    this.thermalId = this.config.thermalId ?? 0;
    this.name = this.config.name || 'DiO Thermostat';
    this.pollSeconds = Math.max(30, this.config.pollSeconds || 120);
    this.token = null;
    this.cached = [];
    this.state = { current: null, target: null, mode: null };

    if (!this.host) {
      this.log.error('No "host" set: enter the IP address of your DiO box in the plugin settings.');
      return;
    }
    api.on('didFinishLaunching', () => this.setup());
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  // ---------- DiO box API ----------

  // Uses Node's http module (not fetch): the box's small web server needs the exact
  // header spelling ("Content-Type") and a closed connection, which fetch does not send.
  post(params, token) {
    const body = new URLSearchParams(params).toString();
    const [hostname, port] = this.host.split(':');
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: hostname,
        port: port ? Number(port) : 80,
        path: '/cgi-bin/api.cgi',
        method: 'POST',
        agent: false,
        timeout: 8000,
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

  async call(params) {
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

  // ---------- HomeKit ----------

  setup() {
    const { Service, Characteristic, uuid } = this.api.hap;
    const id = uuid.generate(`${PLUGIN_NAME}:${this.host}:${this.thermalId}`);

    let acc = this.cached.find((a) => a.UUID === id);
    if (!acc) {
      acc = new this.api.platformAccessory(this.name, id);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    }
    // Remove accessories from older configurations.
    const stale = this.cached.filter((a) => a.UUID !== id);
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);

    acc.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Chacon DiO')
      .setCharacteristic(Characteristic.Model, 'Home box thermal')
      .setCharacteristic(Characteristic.SerialNumber, `${this.host}-${this.thermalId}`);

    const t = acc.getService(Service.Thermostat) || acc.addService(Service.Thermostat, this.name);
    this.svc = t;
    const C = Characteristic;

    t.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -20, maxValue: 60, minStep: 0.1 });
    // The box works in whole degrees (its + / - buttons step by 1 °C).
    t.getCharacteristic(C.TargetTemperature).setProps({ minValue: 5, maxValue: 30, minStep: 1 });
    t.getCharacteristic(C.TargetHeatingCoolingState).setProps({
      validValues: [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.HEAT, C.TargetHeatingCoolingState.AUTO],
    });
    t.getCharacteristic(C.CurrentHeatingCoolingState).setProps({
      validValues: [C.CurrentHeatingCoolingState.OFF, C.CurrentHeatingCoolingState.HEAT],
    });
    t.setCharacteristic(C.TemperatureDisplayUnits, C.TemperatureDisplayUnits.CELSIUS);

    // Apple Home -> DiO box (commands recorded from the box's own Thermostat page):
    //   Off  -> mode 0 (power)
    //   Heat -> mode 6 (manual) with the chosen temperature
    //   Auto -> mode 4 (the box's own schedule)
    t.getCharacteristic(C.TargetHeatingCoolingState).onSet((value) => {
      const mode = value === C.TargetHeatingCoolingState.OFF ? MODE.OFF
        : value === C.TargetHeatingCoolingState.AUTO ? MODE.SCHEDULE
          : MODE.MANUAL;
      this.setThermal(mode, this.state.target);
    });
    t.getCharacteristic(C.TargetTemperature).onSet((value) => {
      // Changing the temperature means manual mode, like the + / - buttons on the box.
      this.setThermal(MODE.MANUAL, value);
    });

    this.refresh();
    setInterval(() => this.refresh(), this.pollSeconds * 1000);
  }

  // Apple Home can send the mode and the temperature a split second apart.
  // Wait briefly, then send one combined command, so the slow box gets one request.
  setThermal(mode, target) {
    const t = Number(target);
    this.pending = {
      mode,
      target: Number.isFinite(t) ? Math.round(t) : (this.pending ? this.pending.target : 17),
    };
    clearTimeout(this.pendingTimer);
    this.pendingTimer = setTimeout(() => this.sendPending(), 600);
  }

  sendPending() {
    const p = this.pending;
    this.pending = null;
    if (!p) return;
    this.queue = (this.queue || Promise.resolve()).then(async () => {
      try {
        await this.call({
          id: String(this.thermalId),
          mode: String(p.mode),
          t_target: String(Math.min(30, Math.max(5, p.target))),
          m_timeout: '0',
          m_delay: '0',
          do: 'setthermalparam',
          level: 'front',
        });
        this.log.info(`Set DiO thermal to ${MODE_NAME[p.mode] || p.mode}${p.mode === MODE.MANUAL ? ` ${p.target} °C` : ''}`);
      } catch (err) {
        this.log.error(`Could not change DiO thermal: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
      await this.refresh();
    });
  }

  async refresh() {
    const C = this.api.hap.Characteristic;
    try {
      const data = await this.call({ id: String(this.thermalId), do: 'getthermalstatus', level: 'front' });
      const s = data.status || {};
      const current = Number(s.t_sensor);
      const target = Number(s.t_target);
      const mode = Number(s.mode);

      if (mode !== this.state.mode) {
        this.log.info(`DiO thermal mode=${mode} state=${s.state} workmode=${data.workmode}`);
      }
      this.state = { current, target, mode };

      if (Number.isFinite(current)) this.svc.updateCharacteristic(C.CurrentTemperature, Math.round(current * 10) / 10);
      if (Number.isFinite(target)) this.svc.updateCharacteristic(C.TargetTemperature, Math.min(30, Math.max(5, target)));

      // 0 = off, 4 = schedule; frost / eco / comfort / holiday / manual all count as Heat.
      this.svc.updateCharacteristic(
        C.TargetHeatingCoolingState,
        mode === MODE.OFF ? C.TargetHeatingCoolingState.OFF
          : mode === MODE.SCHEDULE ? C.TargetHeatingCoolingState.AUTO
            : C.TargetHeatingCoolingState.HEAT,
      );
      // Approximation until the meaning of "state" is known: heating when below target.
      const heating = mode !== MODE.OFF && Number.isFinite(current) && Number.isFinite(target) && current < target;
      this.svc.updateCharacteristic(
        C.CurrentHeatingCoolingState,
        heating ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF,
      );
    } catch (err) {
      this.log.error(`Could not read DiO thermal status: ${err.message}`);
    }
  }
}
