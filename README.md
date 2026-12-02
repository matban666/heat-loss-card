# Heat Loss Card

A Home Assistant Lovelace card that estimates your home's heat loss from what your heat pump actually delivered. Each day becomes one point: the average space heating output against the difference between inside and outside temperature. A straight line through those points, extended to your design temperature, gives the heat output the house needs on the coldest day you design for.

Because it uses measured output rather than a room-by-room calculation, it reflects how the house really behaves, including ventilation and solar or internal gains.

![Heat Loss Card](https://raw.githubusercontent.com/matban666/heat-loss-card/main/screenshots/heat-loss-card.png)

## What it needs

The card reads one value per day from Home Assistant's long-term statistics:

| Daily value | Unit | Statistic ID |
|---|---|---|
| Mean inside temperature | °C | `heat_pump_monitor:daily_mean_inside_temp_<entry_id>` |
| Mean outside temperature | °C | `heat_pump_monitor:daily_mean_outside_temp_<entry_id>` |
| Space heating (CH) heat output | kWh | `heat_pump_monitor:daily_ch_energy_out_<entry_id>` |
| Space heating SCOP (shown in tooltips) | ratio | `heat_pump_monitor:daily_ch_scop_<entry_id>` |

Long-term statistics are never purged by the recorder, so the card can show years of history.

### Heat Pump Monitor

These daily values come from the **[Heat Pump Monitor](https://github.com/matban666/heat-pump-monitor)** integration, which needs to be installed first. You give it:

- inside and outside temperature sensors
- instantaneous electrical input power and heat output power sensors (W or kW)
- a sensor showing whether the heat pump is heating the house (CH) or the hot water (DHW), so it can keep hot-water energy out of the space heating figures

Each night it works out the previous day's averages and totals and stores them as the statistics above. The card finds the integration automatically.

Heat Pump Monitor can also backfill past days when you set it up. By default it uses the recorder's history, which only goes back as far as your recorder keeps (10 days unless you've changed it). If you also log your sensors to InfluxDB, it can backfill from there instead, so the card has a full history from the start.

## Installation

### HACS (custom repository)

1. HACS → ⋮ → **Custom repositories**
2. Repository: `https://github.com/matban666/heat-loss-card`, type **Dashboard**
3. Install **Heat Loss Card**, then reload the browser

### Manual

1. Copy `dist/heat-loss-card.js` to `/config/www/`
2. Add a resource: `/local/heat-loss-card.js`, type **JavaScript Module**
3. Hard-refresh the browser

## Configuration

```yaml
type: custom:heat-loss-card
title: Heat Loss
design_temperature: -3.2
setpoint: 22
confidence_percentage: 90
color_periods:
  - name: 9kW
    endDate: "2025-11-18"
    startColor: "#7ca4d9"
    endColor: "#2468bf"
  - name: 8kW
    endDate: now
    startColor: "#f78d8d"
    endColor: "#ee1a1a"
```

| Option | Default | Description |
|---|---|---|
| `title` | `Heat Loss Characteristic Curve (Historical)` | Card title |
| `start_date` | earliest data | First day plotted (`YYYY-MM-DD`) |
| `end_date` | today | Last day plotted (`YYYY-MM-DD`). Leave unset so the card keeps rolling forward |
| `design_temperature` | `-3.2` | Outside design temperature (°C) to extrapolate to |
| `setpoint` | `21` | Indoor setpoint (°C); design temperature difference = `setpoint − design_temperature` |
| `confidence_percentage` | `90` | Width of the band around the fit, as the central N% of residuals (50–99). Also adjustable live with the card's slider |
| `width` / `height` | `700` / `400` | Chart aspect ratio. The chart fills the card's width and keeps this ratio (minimum height 260px); text stays a fixed size |
| `color_periods` | none | Colour points by period. Each has `name`, `endDate` (`YYYY-MM-DD` or `now`), `startColor`, `endColor` |
| `entry_id` | auto | Heat Pump Monitor config entry to read, if you have more than one |

The card's **From** / **To** date pickers change the plotted window on the fly; they reset to the configured dates when the page reloads.

Days are left out when the inside temperature isn't above the outside temperature or the heat output is zero.

## How the numbers are calculated

- **Average heat output** per day: the day's CH heat output (kWh) ÷ 24.
- **Fit**: least-squares straight line of average heat output against temperature difference, across all plotted days. Colour periods only colour the points.
- **Band**: the fit shifted by the lower and upper percentiles of the residuals, so it holds the central `confidence_percentage`% of days.
- **Estimated heat loss**: the band's upper edge at the design temperature difference. *Expected* is the fit itself; *Range* is the band.

Only space heating (CH) output is used. DHW heat mostly leaves down the drain rather than through the building fabric, and on mild days it would dominate the output and widen the band without saying anything about the house.
