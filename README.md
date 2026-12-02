# Heat Loss Card

A Home Assistant Lovelace card that estimates a building's heat loss from real heat pump data. It plots each day's mean heat output against the inside–outside temperature difference, fits a straight line, and extrapolates it to your design temperature to give the heat output needed on the coldest design day.

Data comes from Home Assistant's long-term statistics, so it needs no InfluxDB and keeps its full history after the recorder purges raw states.

![Heat Loss Card](https://raw.githubusercontent.com/matban666/heat-loss-card/main/screenshots/heat-loss-card.png)

## Requirements

The **Heat Pump Monitor** integration (`heat_pump_monitor`) must be installed and configured. Each night it calculates the daily values this card reads:

- mean inside and outside temperature
- CH (space heating) heat output and SCOP

The card finds the integration's config entry automatically.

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

Days are dropped when the inside temperature isn't above the outside temperature or the heat output is zero.

## How the numbers are calculated

- **Average heat output** per day: the day's CH heat output (kWh) ÷ 24.
- **Fit**: least-squares straight line of average heat output against temperature difference, across all plotted days. Colour periods only colour the points.
- **Band**: the fit shifted by the lower and upper percentiles of the residuals, so it holds the central `confidence_percentage`% of days.
- **Estimated heat loss**: the band's upper edge at the design temperature difference. *Expected* is the fit itself; *Range* is the band.

Only space heating (CH) output is used. DHW heat mostly leaves down the drain rather than through the building fabric, and on mild days it would dominate the output and widen the band without saying anything about the house.
