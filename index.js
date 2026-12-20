'use strict';

const { DioClient } = require('./lib/dio');

// Homebridge plugin for the old DiO / Chacon home box (model 1208A, firmware 2.4.3).
// Thermostat in Apple Home: room temperature and target; Off / Heat (manual, whole
// degrees) / Auto (the box's own schedule). The weekly schedule and the mode
// temperatures are edited in the plugin's settings page (homebridge-ui/).
// Optional extras: mode switches (Comfort / Eco / Frost protection / Holiday) and a
// separate temperature sensor, for Apple Home automations.

const PLUGIN_NAME = 'homebridge-dio-thermal';
const PLATFORM_NAME = 'DioThermal';

// Modes of the box's thermostat, recorded from its Thermostat page.
const MODE = { OFF: 0, FROST: 1, ECO: 2, COMFORT: 3, SCHEDULE: 4, HOLIDAY: 5, MANUAL: 6 };
const MODE_NAME = { 0: 'off', 1: 'frost protection', 2: 'eco', 3: 'comfort', 4: 'schedule', 5: 'holiday', 6: 'manual' };

// Switches shown in Apple Home for the box's preset modes (subtype -> mode).
const MODE_SWITCHES = [
  { subtype: 'comfort', label: 'Comfort', mode: MODE.COMFORT },
  { subtype: 'eco', label: 'Eco', mode: MODE.ECO },
  { subtype: 'frost', label: 'Frost protection', mode: MODE.FROST },
  { subtype: 'holiday', label: 'Holiday', mode: MODE.HOLIDAY },
];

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
    this.modeSwitches = this.config.modeSwitches !== false;
    this.temperatureSensor = this.config.temperatureSensor !== false;
    this.holidayDays = Math.min(60, Math.max(1, Math.round(this.config.holidayDays || 7)));
    this.switches = {};
    this.cached = [];
    this.state = { current: null, target: null, mode: null };

    if (!this.host) {
      this.log.error('No "host" set: enter the IP address of your DiO box in the plugin settings.');
      return;
    }
    this.dio = new DioClient(this.host);
    api.on('didFinishLaunching', () => this.setup());
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  // ---------- HomeKit ----------

  // One accessory per tile in Apple Home: the thermostat, each mode switch and the
  // temperature sensor. (Extra services inside one accessory get folded into a single
  // tile by the Home app, which hides them.)
  accessory(key, name) {
    const { uuid } = this.api.hap;
    const id = uuid.generate(`${PLUGIN_NAME}:${this.host}:${this.thermalId}${key ? `:${key}` : ''}`);
    this.wanted.add(id);
    let acc = this.cached.find((a) => a.UUID === id);
    if (!acc) {
      acc = new this.api.platformAccessory(name, id);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.cached.push(acc);
    }
    const { Service, Characteristic } = this.api.hap;
    acc.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Chacon DiO')
      .setCharacteristic(Characteristic.Model, 'Home box thermal')
      .setCharacteristic(Characteristic.SerialNumber, `${this.host}-${this.thermalId}${key ? `-${key}` : ''}`);
    return acc;
  }

  setup() {
    const { Service, Characteristic } = this.api.hap;
    this.wanted = new Set();

    const acc = this.accessory('', this.name);
    // Version 0.4.0 put switches and the sensor inside the thermostat accessory: remove them.
    for (const svc of [...acc.services]) {
      if (svc.UUID === Service.Switch.UUID || svc.UUID === Service.TemperatureSensor.UUID) acc.removeService(svc);
    }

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

    // ---- mode switches: on = put the box in that mode, off = back to the schedule ----
    if (this.modeSwitches) {
      for (const m of MODE_SWITCHES) {
        const label = `${this.name} ${m.label}`;
        const swAcc = this.accessory(m.subtype, label);
        const sw = swAcc.getService(Service.Switch) || swAcc.addService(Service.Switch, label);
        sw.getCharacteristic(C.On).onSet((on) => {
          if (on) {
            this.setThermal(m.mode, this.state.target);
          } else if (this.state.mode === m.mode || (this.pending && this.pending.mode === m.mode)) {
            this.setThermal(MODE.SCHEDULE, this.state.target);
          }
        });
        this.switches[m.mode] = sw;
      }
    }

    // ---- separate temperature sensor, usable as an automation trigger ----
    let sensor = null;
    if (this.temperatureSensor) {
      const label = `${this.name} Temperature`;
      const sAcc = this.accessory('temperature', label);
      sensor = sAcc.getService(Service.TemperatureSensor) || sAcc.addService(Service.TemperatureSensor, label);
      sensor.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -20, maxValue: 60, minStep: 0.1 });
    }

    // Remove accessories that are no longer wanted (options switched off, old versions).
    const stale = this.cached.filter((x) => !this.wanted.has(x.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.cached = this.cached.filter((x) => this.wanted.has(x.UUID));
    }
    this.sensor = sensor;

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
        const timeout = p.mode === MODE.HOLIDAY ? this.holidayEnd() : 0;
        await this.dio.setThermalParam(this.thermalId, p.mode, Math.min(30, Math.max(5, p.target)), timeout);
        const extra = p.mode === MODE.MANUAL ? ` ${p.target} °C`
          : p.mode === MODE.HOLIDAY ? ` until ${new Date(this.holidayEnd() * 1000).toISOString().slice(0, 10)}` : '';
        this.log.info(`Set DiO thermal to ${MODE_NAME[p.mode] || p.mode}${extra}`);
      } catch (err) {
        this.log.error(`Could not change DiO thermal: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
      await this.refresh();
    });
  }

  // End of a holiday started now: midnight (UTC, as the box's own page does) after
  // the configured number of days. The box then returns to its schedule.
  holidayEnd() {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000) + this.holidayDays * 86400;
  }

  async refresh() {
    const C = this.api.hap.Characteristic;
    try {
      const data = await this.dio.getThermalStatus(this.thermalId);
      const s = data.status || {};
      const current = Number(s.t_sensor);
      const target = Number(s.t_target);
      const mode = Number(s.mode);

      if (mode !== this.state.mode) {
        this.log.info(`DiO thermal mode=${mode} state=${s.state} workmode=${data.workmode}`);
      }
      this.state = { current, target, mode };

      if (Number.isFinite(current)) {
        const t = Math.round(current * 10) / 10;
        this.svc.updateCharacteristic(C.CurrentTemperature, t);
        if (this.sensor) this.sensor.updateCharacteristic(C.CurrentTemperature, t);
      }
      for (const [switchMode, sw] of Object.entries(this.switches)) {
        sw.updateCharacteristic(C.On, Number(switchMode) === mode);
      }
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
