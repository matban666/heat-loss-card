class HeatLossCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._data = null;
    this._loading = true;
  }
  connectedCallback() {
    this.style.display = 'block'; // custom elements are inline by default, which can measure as zero width
    // Draw at the card's real pixel width (like the timeline card) so text stays a fixed size
    // on phone and desktop, instead of stretching a fixed-size drawing to fit.
    if (!this._resizeObserver && window.ResizeObserver) {
      this._resizeObserver = new ResizeObserver(() => {
        const w = Math.round(this.getBoundingClientRect().width);
        if (!w || w === this._renderedWidth || this._loading || !this._data || !this._data.length) return;
        cancelAnimationFrame(this._resizeFrame);
        this._resizeFrame = requestAnimationFrame(() => this.render());
      });
    }
    this._resizeObserver?.observe(this);
  }

  disconnectedCallback() {
    this._resizeObserver?.disconnect();
    cancelAnimationFrame(this._resizeFrame);
  }


  setConfig(config) {
    this._from = this._to = null; // a new config resets any From/To picked on the card
    this.config = {
      ...config,
      // YYYY-MM-DD, inclusive. Blank start = earliest data; blank end = today (keeps the card rolling)
      start_date: config.start_date || '',
      end_date: config.end_date || '',
      design_temperature: config.design_temperature || -3.2,
      setpoint: config.setpoint || 21.0,
      title: config.title || 'Heat Loss Characteristic Curve (Historical)',
      confidence_percentage: config.confidence_percentage || 90,
      width: config.width || 700,
      height: config.height || 400,
      color_periods: config.color_periods || null,
    };
  }

  set hass(hass) {
    const firstHass = !this._hass;
    this._hass = hass;
    if (this.config && firstHass) {
      this.fetchData();
    }
  }

  async fetchData() {
    const requestId = (this._requestId = (this._requestId || 0) + 1);
    this._loading = true;
    this._error = null;
    this.render();

    try {
      const entryId = await this._getEntryId();
      const sid = (type) => `heat_pump_monitor:${type}_${entryId}`;
      // Space heating only: DHW heat leaves down the drain, not through the building fabric
      const types = ['daily_mean_inside_temp', 'daily_mean_outside_temp', 'daily_ch_energy_out', 'daily_ch_scop'];

      // Whole history: one row per day per series is small, and From/To then filter without refetching
      const end = new Date();
      const start = new Date('2000-01-01T00:00:00');
      const stats = await this._hass.callWS({
        type: 'recorder/statistics_during_period',
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        statistic_ids: types.map(sid),
        period: 'day',
        types: ['mean'],
      });
      if (requestId !== this._requestId) return; // superseded by a newer fetch

      // Index each series by local calendar date (the integration writes one row per local day)
      const byDate = {};
      types.forEach((t) => {
        (stats[sid(t)] || []).forEach((row) => {
          if (row.mean === null || row.mean === undefined) return;
          (byDate[this._localDate(row.start)] ||= {})[t] = row.mean;
        });
      });

      const data = [];
      Object.keys(byDate).sort().forEach((date) => {
        const d = byDate[date];
        const inside = d.daily_mean_inside_temp;
        const outside = d.daily_mean_outside_temp;
        const energy = d.daily_ch_energy_out;
        if (inside === undefined || outside === undefined || energy === undefined) return;
        const tempDelta = inside - outside;
        const avgHeatOutput = energy / 24;
        if (tempDelta <= 0 || avgHeatOutput <= 0) return;
        data.push({
          date,
          inside_temp: inside,
          outside_temp: outside,
          daily_energy_kwh: energy,
          temp_delta: tempDelta,
          avg_heat_output_kw: avgHeatOutput,
          scop: d.daily_ch_scop ?? 0,
        });
      });

      this._allData = data;
      this._loading = false;
      this.render();
    } catch (error) {
      if (requestId !== this._requestId) return;
      console.error('heat-loss-card: failed to fetch statistics:', error);
      this._loading = false;
      this._error = error.message || String(error);
      this.render();
    }
  }

  async _getEntryId() {
    if (this.config.entry_id) return this.config.entry_id;
    if (this._entryId) return this._entryId;
    const entries = await this._hass.callWS({ type: 'config_entries/get', domain: 'heat_pump_monitor' });
    if (!entries || entries.length === 0) {
      throw new Error('Heat Pump Monitor integration is not set up');
    }
    const entry = entries.find((e) => e.state === 'loaded') || entries[0];
    this._entryId = entry.entry_id;
    return this._entryId;
  }

  _localDate(start) {
    const d = new Date(typeof start === 'number' ? start : Date.parse(start));
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  render() {
    if (this._loading) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          <div style="padding: 16px; text-align: center;">
            <div style="margin-bottom: 8px;">Loading statistics...</div>
            <div style="font-size: 12px; color: var(--secondary-text-color);">
              Querying Home Assistant long-term statistics
            </div>
          </div>
        </ha-card>
      `;
      return;
    }

    if (this._error) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          ${this.renderControls()}
          <div style="padding: 16px; color: var(--error-color);">
            <strong>Error:</strong> ${this._error}
          </div>
        </ha-card>
      `;
      this.setupControlListeners();
      return;
    }

    const { from, to } = this._window();
    this._data = (this._allData || []).filter((d) => d.date >= from && d.date <= to);

    if (this._data.length === 0) {
      this.shadowRoot.innerHTML = `
        <ha-card>
          ${this.renderControls()}
          <div style="padding: 16px;">
            No heating days with data between ${this._fmtDate(from)} and ${this._fmtDate(to)}.
          </div>
        </ha-card>
      `;
      this.setupControlListeners();
      return;
    }

    this.renderChart(this._data);
  }

  _today() {
    return this._localDate(Date.now());
  }

  // Effective inclusive window: card overrides (this._from/_to) win over config; blanks fall back to data bounds / today
  _window() {
    const earliest = this._allData && this._allData.length ? this._allData[0].date : this._today();
    const from = this._from || this.config.start_date || earliest;
    const to = this._to || this.config.end_date || this._today();
    return { from, to, earliest };
  }

  _fmtDate(iso) {
    return new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  renderControls() {
    return `
      <div style="padding: 12px 16px; background: var(--secondary-background-color); border-bottom: 1px solid var(--divider-color);">
        <div style="display: flex; gap: 24px; align-items: center; flex-wrap: wrap;">
          <div style="display: flex; gap: 12px; flex-wrap: wrap;">
            ${['from', 'to'].map((k) => `
            <label style="display: flex; flex-direction: column; font-size: 12px; color: var(--secondary-text-color); gap: 4px;">
              ${k === 'from' ? 'From' : 'To'}
              <input type="date" class="date-input" data-field="${k}"
                     value="${this._window()[k]}" min="${this._window().earliest}" max="${this._today()}"
                     style="padding: 6px 8px; border-radius: 4px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); color-scheme: light dark; font: inherit;" />
            </label>`).join('')}
          </div>
          <div style="flex: 1; min-width: 200px;">
            <label style="display: block; font-size: 12px; color: var(--secondary-text-color); margin-bottom: 4px;">
              Confidence Level: <strong>${this.config.confidence_percentage}%</strong>
            </label>
            <input
              type="range"
              min="50"
              max="99"
              value="${this.config.confidence_percentage}"
              class="control-slider"
              data-field="confidence_percentage"
              style="width: 100%;"
            />
            <div style="display: flex; justify-content: space-between; font-size: 10px; color: var(--secondary-text-color); margin-top: 2px;">
              <span>50%</span>
              <span>99%</span>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  setupControlListeners() {
    this.shadowRoot.querySelectorAll('.date-input').forEach((input) => {
      input.addEventListener('change', (e) => {
        // Clearing a field reverts to the configured/default bound
        const v = e.target.value;
        if (e.target.dataset.field === 'from') this._from = v || null; else this._to = v || null;
        const { from, to } = this._window();
        if (from > to) { // keep the window valid: move the other bound to meet the edited one
          if (e.target.dataset.field === 'from') this._to = from; else this._from = to;
        }
        this.render(); // data is already loaded; just re-filter
      });
    });

    const sliders = this.shadowRoot.querySelectorAll('.control-slider');
    sliders.forEach(slider => {
      slider.addEventListener('input', (e) => {
        const field = e.target.dataset.field;
        const value = parseInt(e.target.value);
        this.config[field] = value;
        // Update the label
        const label = e.target.previousElementSibling;
        if (field === 'confidence_percentage') {
          label.innerHTML = `Confidence Level: <strong>${value}%</strong>`;
        }
      });
      // Re-derive the bounds from loaded data on release (re-rendering mid-drag would replace the slider)
      slider.addEventListener('change', () => this.render());
    });
  }

  renderChart(data) {
    const title = this.config.title;
    const confidencePercentage = this.config.confidence_percentage;
    const cardWidth = Math.round(this.getBoundingClientRect().width);
    this._renderedWidth = cardWidth;
    // Chart spans the card minus the wrapper's 16px padding each side; fall back to config before layout
    const width = cardWidth > 0 ? cardWidth - 32 : this.config.width;
    const height = Math.max(260, Math.round(width * this.config.height / this.config.width));
    const padding = { top: 12, right: 40, bottom: 60, left: 60 }; // top: just room for the top tick label

    const chartWidth = width - padding.left - padding.right;
    const chartHeight = height - padding.top - padding.bottom;

    const maxTempDelta = this.config.setpoint - this.config.design_temperature;

    // Dynamic sizing for responsiveness
    // Fixed pixel sizes: the SVG is drawn at real size, so these are what you see on any screen
    const baseSvgFontSize = 12;
    const axisLabelFontSize = 13;
    const baseCircleRadius = 4;
    // Daily points shrink on narrow plots so phone-width charts aren't a solid mass: 4px wide, 2px on a phone
    const pointRadius = Math.max(2, Math.min(baseCircleRadius, chartWidth / 130));
    const baseStrokeWidth = 1.5;
    const gridLineStrokeWidth = 0.75;

    // Calculate data ranges
    const tempDeltas = data.map(d => d.temp_delta);
    const heatOutputs = data.map(d => d.avg_heat_output_kw);

    const minTemp = Math.floor(Math.min(...tempDeltas));
    const maxTemp = Math.max(maxTempDelta, Math.ceil(Math.max(...tempDeltas)));

    // Calculate linear regression
    const regression = this.calculateLinearRegression(tempDeltas, heatOutputs);

    // Calculate residuals
    const residuals = tempDeltas.map((tempDelta, i) => {
      const predictedHeat = regression.slope * tempDelta + regression.intercept;
      return heatOutputs[i] - predictedHeat;
    });

    // Calculate percentile bounds
    const sortedResiduals = [...residuals].sort((a, b) => a - b);
    const lowerPercentileIndex = Math.floor(sortedResiduals.length * (100 - confidencePercentage) / 200);
    const upperPercentileIndex = Math.ceil(sortedResiduals.length * (100 + confidencePercentage) / 200) - 1;
    const lowerBoundOffset = sortedResiduals[lowerPercentileIndex];
    const upperBoundOffset = sortedResiduals[upperPercentileIndex];

    // Calculate extrapolated heat output
    const extrapolatedHeat = regression.slope * maxTempDelta + regression.intercept;
    const extrapolatedHeatUpper = extrapolatedHeat + upperBoundOffset;
    const extrapolatedHeatLower = extrapolatedHeat + lowerBoundOffset;

    // Adjust y-axis
    const minHeat = Math.floor(Math.min(...heatOutputs, extrapolatedHeatLower) * 0.95);
    const maxHeat = Math.ceil(Math.max(...heatOutputs, extrapolatedHeatUpper) * 1.05);

    // --- New Color Logic ---
    const dates = data.map(d => new Date(d.date).getTime());
    const minDate = Math.min(...dates);
    const maxDate = Math.max(...dates);
    const dateRange = maxDate - minDate || 1;

    const colorToRgb = (color) => {
      const div = document.createElement('div');
      div.style.color = color;
      document.body.appendChild(div);
      const computedColor = window.getComputedStyle(div).color;
      document.body.removeChild(div);
      const [r, g, b] = computedColor.match(/\d+/g).map(Number);
      return { r, g, b };
    }

    const getGradientColor = (startColor, endColor, ratio) => {
      const s = colorToRgb(startColor);
      const e = colorToRgb(endColor);
      const r = Math.round(s.r + (e.r - s.r) * ratio);
      const g = Math.round(s.g + (e.g - s.g) * ratio);
      const b = Math.round(s.b + (e.b - s.b) * ratio);
      return `rgb(${r}, ${g}, ${b})`;
    }

    let periods;
    if (this.config.color_periods && this.config.color_periods.length > 0) {
      periods = this.config.color_periods.map(p => ({
        endDate: p.endDate === 'now' ? new Date(maxDate) : new Date(p.endDate),
        startColor: p.startColor,
        endColor: p.endColor,
        name: p.name || ''
      })).sort((a, b) => a.endDate - b.endDate);
    }

    const getAppearanceForPoint = (dateStr) => {
      const timestamp = new Date(dateStr).getTime();

      if (!periods) {
        // Fallback to original behavior
        const ratio = (timestamp - minDate) / dateRange;
        const hue = 120 * (1 - ratio);
        return { color: `hsl(${hue}, 70%, 50%)`, name: '' };
      }

      // Find the correct period for the current data point
      let period = periods.find(p => timestamp <= p.endDate.getTime());
      if (!period) {
        // If not in any period, use the last one (for points after the last defined endDate, if it's not 'now')
        period = periods[periods.length - 1];
      }

      const periodIndex = periods.indexOf(period);
      const periodStartDate = periodIndex === 0 ? minDate : periods[periodIndex - 1].endDate.getTime();
      const periodEndDate = period.endDate.getTime();
      
      const periodDuration = periodEndDate - periodStartDate;
      const timeInPeriod = timestamp - periodStartDate;
      const ratio = periodDuration > 0 ? Math.max(0, Math.min(1, timeInPeriod / periodDuration)) : 1;

      return {
        color: getGradientColor(period.startColor, period.endColor, ratio),
        name: period.name
      };
    };
    // --- End of New Color Logic ---

    // Create scales
    const scaleX = (value) => padding.left + ((value - minTemp) / (maxTemp - minTemp)) * chartWidth;
    const scaleY = (value) => height - padding.bottom - ((value - minHeat) / (maxHeat - minHeat)) * chartHeight;

    // Generate axis ticks
    const xTicks = this.generateTicks(minTemp, maxTemp, Math.max(4, Math.min(8, Math.floor(chartWidth / 70) + 1)));
    const yTicks = this.generateTicks(minHeat, maxHeat, Math.max(4, Math.min(8, Math.floor(chartHeight / 40) + 1)));

    // Generate grid lines
    const gridLines = xTicks.map(tick => `
      <line x1="${scaleX(tick)}" y1="${padding.top}"
            x2="${scaleX(tick)}" y2="${height - padding.bottom}"
            stroke="#c0c0c0" stroke-width="${gridLineStrokeWidth}" />
    `).join('') + yTicks.map(tick => `
      <line x1="${padding.left}" y1="${scaleY(tick)}"
            x2="${width - padding.right}" y2="${scaleY(tick)}"
            stroke="#c0c0c0" stroke-width="${gridLineStrokeWidth}" />
    `).join('');

    // Generate axis labels
    const xAxisLabels = xTicks.map(tick => `
      <text x="${scaleX(tick)}" y="${height - padding.bottom + 20}"
            text-anchor="middle" font-size="${baseSvgFontSize}" class="tick-label">
        ${tick.toFixed(1)}
      </text>
    `).join('');

    const yAxisLabels = yTicks.map(tick => `
      <text x="${padding.left - 10}" y="${scaleY(tick) + 4}"
            text-anchor="end" font-size="${baseSvgFontSize}" class="tick-label">
        ${tick.toFixed(1)}
      </text>
    `).join('');

    // Helper function to get color based on date
    const getColorForDate = (dateStr) => {
      const timestamp = new Date(dateStr).getTime();
      const ratio = (timestamp - minDate) / dateRange;
      const hue = 120 * (1 - ratio);
      return `hsl(${hue}, 70%, 50%)`;
    };

    // Generate regression line
    const x1 = minTemp;
    const y1 = regression.slope * x1 + regression.intercept;
    const y1Upper = y1 + upperBoundOffset;
    const y1Lower = y1 + lowerBoundOffset;
    const x2 = maxTempDelta;
    const y2 = regression.slope * x2 + regression.intercept;
    const y2Upper = y2 + upperBoundOffset;
    const y2Lower = y2 + lowerBoundOffset;

    const regressionLine = `
      <line x1="${scaleX(x1)}" y1="${scaleY(y1Upper)}"
            x2="${scaleX(x2)}" y2="${scaleY(y2Upper)}"
            stroke="#ff9999" stroke-width="${baseStrokeWidth * 1.5}" stroke-dasharray="3,3" opacity="0.6" />
      <circle cx="${scaleX(x2)}" cy="${scaleY(y2Upper)}" r="${baseCircleRadius * 0.75}"
              fill="#ff9999" stroke="white" stroke-width="${baseStrokeWidth * 1.5}" />
      <line x1="${scaleX(x1)}" y1="${scaleY(y1)}"
            x2="${scaleX(x2)}" y2="${scaleY(y2)}"
            stroke="#ff6b6b" stroke-width="${baseStrokeWidth * 2}" stroke-dasharray="5,5" opacity="0.8" />
      <circle cx="${scaleX(x2)}" cy="${scaleY(y2)}" r="${baseCircleRadius}"
              fill="#ff6b6b" stroke="white" stroke-width="${baseStrokeWidth * 2}" />
      <line x1="${scaleX(x1)}" y1="${scaleY(y1Lower)}"
            x2="${scaleX(x2)}" y2="${scaleY(y2Lower)}"
            stroke="#ff9999" stroke-width="${baseStrokeWidth * 1.5}" stroke-dasharray="3,3" opacity="0.6" />
      <circle cx="${scaleX(x2)}" cy="${scaleY(y2Lower)}" r="${baseCircleRadius * 0.75}"
              fill="#ff9999" stroke="white" stroke-width="${baseStrokeWidth * 1.5}" />
    `;

    const estimatedHeatLoss = y2Upper.toFixed(2);
    const expectedHeatLoss = y2.toFixed(2);
    const estimatedHeatLossLower = y2Lower.toFixed(2);

    // Generate data points
    const points = data.map((point, i) => {
      const cx = scaleX(point.temp_delta);
      const cy = scaleY(point.avg_heat_output_kw);
      const { color, name } = getAppearanceForPoint(point.date);
      const dateFormatted = new Date(point.date).toLocaleDateString('en-GB', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
      const isLatest = i === data.length - 1;

      return `
        <circle cx="${cx}" cy="${cy}" r="${pointRadius}" fill="${color}"
                data-index="${i}"
                data-date="${dateFormatted}"
                data-temp-delta="${point.temp_delta.toFixed(1)}"
                data-heat-output="${point.avg_heat_output_kw.toFixed(2)}"
                data-daily-energy="${point.daily_energy_kwh.toFixed(1)}"
                data-inside-temp="${point.inside_temp.toFixed(1)}"
                data-outside-temp="${point.outside_temp.toFixed(1)}"
                data-scop="${point.scop.toFixed(2)}"
                data-period-name="${name}"
                class="data-point ${isLatest ? 'latest-point' : ''}"
                style="cursor: pointer;">
        </circle>
      `;
    }).join('');

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { padding: 0; position: relative; font-size: 14px; } /* Base font size for the card */
        .chart-container-wrapper { padding: 16px; }
        .chart-title {
          text-align: center;
          font-size: 18px;
          font-weight: bold;
          margin-bottom: 8px;
          color: var(--primary-text-color);
        }
        .chart-subtitle {
          text-align: center;
          font-size: 0.85em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-bottom: 4px;
        }
        .chart-container { position: relative; width: 100%; }
        svg { display: block; max-width: 100%; }
        .data-point {
          --data-point-r: ${pointRadius}px;
          --data-point-stroke-width: ${baseStrokeWidth}px;
          r: var(--data-point-r);
          stroke-width: var(--data-point-stroke-width);
        }
        .data-point:hover {
          r: calc(var(--data-point-r) * 1.75); /* Scale up on hover */
          stroke-width: calc(var(--data-point-stroke-width) * 1.5);
        }
        @keyframes pulsate {
          0%, 100% { r: var(--data-point-r); opacity: 1; }
          50% { r: calc(var(--data-point-r) * 1.75); opacity: 0.7; }
        }
        .latest-point {
          animation: pulsate 2s ease-in-out infinite;
        }
        .axis-label { font-size: ${axisLabelFontSize}px; font-weight: bold; fill: var(--primary-text-color); }
        .tick-label { fill: var(--secondary-text-color); }
        .axis-line { stroke: var(--primary-text-color); opacity: 0.5; }
        .tooltip {
          position: absolute;
          background: rgba(0, 0, 0, 0.9);
          color: white;
          padding: 10px;
          border-radius: 4px;
          font-size: 0.9em; /* Relative to ha-card font-size */
          pointer-events: none;
          opacity: 0;
          transition: opacity 0.2s;
          z-index: 1000;
          white-space: nowrap;
        }
        .tooltip.visible { opacity: 1; }
        .info-panel {
          display: flex;
          justify-content: space-around;
          margin-top: 20px;
          padding: 12px;
          background: var(--secondary-background-color);
          border-radius: 8px;
        }
        .info-item { text-align: center; flex: 1; }
        .info-label {
          font-size: 0.85em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-bottom: 4px;
        }
        .info-value {
          font-size: 1.2em; /* Relative to ha-card font-size */
          font-weight: bold;
          color: var(--primary-text-color);
        }
        .info-unit {
          font-size: 1em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-left: 2px;
        }
        .info-range {
          font-size: 0.75em; /* Relative to ha-card font-size */
          color: var(--secondary-text-color);
          margin-top: 2px;
          font-style: italic;
        }
      </style>
      <ha-card>
        ${this.renderControls()}
        <div class="chart-container-wrapper">
          <div class="chart-title">${title}</div>
          <div class="chart-subtitle">
            Based on ${data.length} days of Home Assistant long-term statistics
          </div>
          <div class="chart-container">
          <div class="tooltip"></div>
          <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" >
            ${gridLines}
            <line x1="${padding.left}" y1="${padding.top}"
                  x2="${padding.left}" y2="${height - padding.bottom}"
                  class="axis-line" stroke-width="${baseStrokeWidth}" />
            <line x1="${padding.left}" y1="${height - padding.bottom}"
                  x2="${width - padding.right}" y2="${height - padding.bottom}"
                  class="axis-line" stroke-width="${baseStrokeWidth}" />
            ${xAxisLabels}
            ${yAxisLabels}
            <text x="${width / 2}" y="${height - 10}"
                  text-anchor="middle" class="axis-label">
              Temperature Difference (°C)
            </text>
            <text x="${-(height / 2)}" y="15"
                  text-anchor="middle" class="axis-label"
                  transform="rotate(-90)">
              Average Heat Output (kW)
            </text>
            ${regressionLine}
            ${points}
          </svg>
          </div>
          <div class="info-panel">
          <div class="info-item">
            <div class="info-label">Design Temperature</div>
            <div class="info-value">
              ${this.config.design_temperature.toFixed(1)}<span class="info-unit">°C</span>
            </div>
          </div>
          <div class="info-item">
            <div class="info-label">Indoor Setpoint</div>
            <div class="info-value">
              ${this.config.setpoint.toFixed(1)}<span class="info-unit">°C</span>
            </div>
          </div>
          <div class="info-item">
            <div class="info-label">Estimated Heat Loss</div>
            <div class="info-value">
              ${estimatedHeatLoss}<span class="info-unit">kW</span>
            </div>
            <div class="info-range">
              Expected: ${expectedHeatLoss} kW | Range: ${estimatedHeatLossLower}-${estimatedHeatLoss} kW
            </div>
          </div>
          </div>
        </div>
      </ha-card>
    `;

    this.setupControlListeners();
    this.setupTooltip();
  }

  setupTooltip() {
    const tooltip = this.shadowRoot.querySelector('.tooltip');
    const points = this.shadowRoot.querySelectorAll('.data-point');

    points.forEach(point => {
      point.addEventListener('mouseenter', (e) => {
        const date = e.target.getAttribute('data-date');
        const tempDelta = e.target.getAttribute('data-temp-delta');
        const heatOutput = e.target.getAttribute('data-heat-output');
        const dailyEnergy = e.target.getAttribute('data-daily-energy');
        const insideTemp = e.target.getAttribute('data-inside-temp');
        const outsideTemp = e.target.getAttribute('data-outside-temp');
        const scop = e.target.getAttribute('data-scop');
        const periodName = e.target.getAttribute('data-period-name');

        let mainTitle = `<strong>${date}</strong>`;
        if (periodName) {
            mainTitle += ` | ${periodName}`;
        }

        tooltip.innerHTML = `
          ${mainTitle}<br>
          Hourly Heat Output: ${heatOutput} kW<br>
          Daily Heat Output: ${dailyEnergy} kWh<br>
          Inside: ${insideTemp}°C | Outside: ${outsideTemp}°C<br>
          Temp Delta: ${tempDelta}°C<br>
          SCOP: ${scop}
        `;
        tooltip.classList.add('visible');
      });

      point.addEventListener('mousemove', (e) => {
        const container = this.shadowRoot.querySelector('.chart-container');
        const rect = container.getBoundingClientRect();
        
        // Handle both mouse and touch events
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;

        const relativeX = clientX - rect.left;

        // Position tooltip to the left if in the right third of the chart, otherwise to the right
        if (relativeX > (rect.width * 2 / 3)) {
          tooltip.style.left = (relativeX - tooltip.offsetWidth - 15) + 'px';
        } else {
          tooltip.style.left = (relativeX + 15) + 'px';
        }
        tooltip.style.top = (clientY - rect.top - 15) + 'px';
      });

      point.addEventListener('mouseleave', () => {
        tooltip.classList.remove('visible');
      });
    });
  }

  generateTicks(min, max, count) {
    const range = max - min;
    const step = range / (count - 1);
    const ticks = [];
    for (let i = 0; i < count; i++) {
      ticks.push(min + (step * i));
    }
    return ticks;
  }

  calculateLinearRegression(xValues, yValues) {
    const n = xValues.length;
    const sumX = xValues.reduce((a, b) => a + b, 0);
    const sumY = yValues.reduce((a, b) => a + b, 0);
    const sumXY = xValues.reduce((sum, x, i) => sum + x * yValues[i], 0);
    const sumX2 = xValues.reduce((sum, x) => sum + x * x, 0);

    const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
    const intercept = (sumY - slope * sumX) / n;

    return { slope, intercept };
  }

  getCardSize() {
    return 5;
  }

  static getConfigElement() {
    return document.createElement('heat-loss-card-editor');
  }

  static getStubConfig() {
    return {
      confidence_percentage: 90,
      design_temperature: -3.2,
      setpoint: 21.0,
      title: 'Heat Loss Characteristic Curve',
      width: 700,
      height: 400,
      color_periods: null,
    };
  }
}

class HeatLossCardEditor extends HTMLElement {
  setConfig(config) {
    // heat_type was removed in v1.1.0 (CH only); drop retired keys so saving from the editor cleans old configs
    // days was replaced by start_date/end_date in v1.1.0
    const { heat_type, days, ...rest } = config;
    config = rest;
    this._config = {
      confidence_percentage: 90,
      design_temperature: -3.2,
      setpoint: 21.0,
      title: 'Heat Loss Characteristic Curve',
      width: 700,
      height: 400,
      color_periods: null,
      ...config
    };
    this.render();
  }

  configChanged(newConfig) {
    const event = new Event('config-changed', {
      bubbles: true,
      composed: true,
    });
    event.detail = { config: newConfig };
    this.dispatchEvent(event);
  }

  render() {
    if (!this._config) {
      return;
    }

    const config = this._config;

    this.innerHTML = `
      <style>
        .config-row {
          display: flex;
          align-items: center;
          padding: 8px 0;
        }
        .config-label {
          flex: 1;
          font-weight: 500;
        }
        .config-input {
          flex: 2;
        }
        .config-section {
          margin-top: 16px;
          padding-top: 16px;
          border-top: 1px solid var(--divider-color);
        }
        .config-section-title {
          font-size: 14px;
          font-weight: 600;
          color: var(--primary-text-color);
          margin-bottom: 8px;
        }
        ha-textfield {
          width: 100%;
        }
        .helper-text {
          font-size: 12px;
          color: var(--secondary-text-color);
          margin-top: 4px;
        }
      </style>

      <div class="config-section">
        <div class="config-section-title">Display Settings</div>

        <div class="config-row">
          <div class="config-label">Card Title</div>
          <div class="config-input">
            <ha-textfield
              type="text"
              value="${config.title}"
              configValue="title"
            ></ha-textfield>
            <div class="helper-text">Title displayed on the card</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Chart Width</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.width}"
              configValue="width"
              min="400"
              max="2000"
            ></ha-textfield>
            <div class="helper-text">Chart width in pixels (400-2000)</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Chart Height</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.height}"
              configValue="height"
              min="300"
              max="1000"
            ></ha-textfield>
            <div class="helper-text">Chart height in pixels (300-1000)</div>
          </div>
        </div>
      </div>

      <div class="config-section">
        <div class="config-section-title">Data Analysis</div>

        <div class="config-row">
          <div class="config-label">Start Date</div>
          <div class="config-input">
            <ha-textfield
              type="date"
              value="${config.start_date || ''}"
              configValue="start_date"
            ></ha-textfield>
            <div class="helper-text">First day plotted. Leave blank for the earliest available data.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">End Date</div>
          <div class="config-input">
            <ha-textfield
              type="date"
              value="${config.end_date || ''}"
              configValue="end_date"
            ></ha-textfield>
            <div class="helper-text">Last day plotted. Leave blank to always run to today.</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Confidence Level</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.confidence_percentage}"
              configValue="confidence_percentage"
              min="50"
              max="99"
            ></ha-textfield>
            <div class="helper-text">Statistical confidence level for heat loss bounds (50-99%)</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Design Temperature</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.design_temperature}"
              configValue="design_temperature"
              step="0.1"
            ></ha-textfield>
            <div class="helper-text">Design outside temperature in °C (for heat output calculation)</div>
          </div>
        </div>

        <div class="config-row">
          <div class="config-label">Indoor Setpoint</div>
          <div class="config-input">
            <ha-textfield
              type="number"
              value="${config.setpoint}"
              configValue="setpoint"
              step="0.1"
            ></ha-textfield>
            <div class="helper-text">Target indoor temperature in °C</div>
          </div>
        </div>

        <div class="config-row">
            <div class="config-label">Color Periods</div>
            <div class="config-input">
                <div class="helper-text">Configure color periods via YAML. See card documentation for examples.</div>
            </div>
        </div>
      </div>
    `;

    // Set up event listeners after rendering
    this.querySelectorAll('ha-textfield').forEach(field => {
      field.addEventListener('input', this._valueChanged.bind(this));
    });
  }

  _valueChanged(ev) {
    if (!this._config || !ev.target) {
      return;
    }
    const target = ev.target;
    const configValue = target.getAttribute('configValue');
    let value = target.value;

    if (!configValue) {
      return;
    }

    // Convert numeric fields
    if (['confidence_percentage', 'design_temperature', 'setpoint', 'width', 'height'].includes(configValue)) {
      value = parseFloat(value);
    }

    if (this._config[configValue] === value) {
      return;
    }

    const newConfig = {
      ...this._config,
      [configValue]: value,
    };
    if (['start_date', 'end_date'].includes(configValue) && !value) delete newConfig[configValue];

    this.configChanged(newConfig);
  }
}

customElements.define('heat-loss-card', HeatLossCard);
customElements.define('heat-loss-card-editor', HeatLossCardEditor);

window.customCards = window.customCards || [];
window.customCards.push({
  type: 'heat-loss-card',
  name: 'Heat Loss Card',
  description: 'Heat loss characteristic: daily mean heat output vs inside-outside temperature difference, from Home Assistant long-term statistics'
});
