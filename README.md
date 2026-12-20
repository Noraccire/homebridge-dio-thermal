# homebridge-dio-thermal

Homebridge plugin for the **old Chacon DiO home box** (model 1208A, web interface firmware 2.4.x).
It shows the box's thermostat in Apple Home.

Not for the newer Wi-Fi / cloud DiO hubs (DiO Home+); those have their own integrations.

## What it does

| Apple Home | DiO box |
|---|---|
| Heat + temperature | manual mode, whole degrees |
| Off | off |
| Auto | the box's own weekly schedule |

- Optional switches for the box's preset modes: **Comfort**, **Eco**, **Frost protection** and
  **Holiday** (for a configurable number of days). Turning a switch off returns to the schedule.
- Optional separate **temperature sensor**, handy as an automation trigger.
- Room temperature comes from the temperature sensor linked to the box's thermostat.
- The status is read every 120 seconds by default (the box is slow).
- "Heating" in Apple Home is an estimate (room colder than target), not the heaters' real state.
- The weekly schedule and the Comfort / Eco / Holiday temperatures are edited in the plugin's
  settings page in the Homebridge UI (they are stored in the box itself).

## Install

Search for **homebridge-dio-thermal** in the Homebridge UI (Plugins), install it, and fill in
the IP address of your DiO box. Or add this to the `platforms` list in `config.json`:

```json
{
    "platform": "DioThermal",
    "name": "DiO Thermostat",
    "host": "192.168.1.50",
    "thermalId": 0,
    "pollSeconds": 120
}
```

## DiO box API notes

All requests: `POST http://<box>/cgi-bin/api.cgi`, form-encoded.

- Token: `do=webappinit&level=setup` with header `X-Token: 0000000000000000`.
  The box returns its token in the `X-Token` response header; send it as `X-Token` on later requests.
- Status: `id=0&do=getthermalstatus&level=front` → `t_sensor`, `t_target`, `mode`, `state`
- Settings: `id=0&do=getthermal&level=front` → sensor, receivers, weekly `plans` `[day, "HH:MM", temp]` (day 0 = Sunday … 6 = Saturday, 4 switch points per day)
- Set mode / temperature: `id=0&mode=<m>&t_target=<t>&m_timeout=0&m_delay=0&do=setthermalparam&level=front`
- Modes: 0 off, 1 frost protection, 2 eco, 3 comfort, 4 schedule, 5 holiday, 6 manual
- Holiday needs `m_timeout` = end as Unix time (seconds) and `m_delay` = seconds remaining until then
- Switch a device: `devid=<id>&cmd=1|2&do=sendcmd&level=setup` (1 = on, 2 = off)

The box's web server handles one request at a time and does not work with Node's built-in
`fetch`; the plugin uses the `http` module with exact header names and `Connection: close`.

## License

MIT
