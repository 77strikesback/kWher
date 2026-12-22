(() => {
  "use strict";

  const STORAGE_KEY = "home-energy-tracker-v1";
  const LOCATIONS = ["BLO", "MANSO", "TRAV"];
  const LOCATION_NAMES = { BLO: "Blo", MANSO: "Manso", TRAV: "Trav" };
  const ENERGY_NAMES = { electricity: "Electricity", gas: "Gas" };
  const MONTH_FORMAT = new Intl.DateTimeFormat("en", { month: "short", year: "2-digit" });
  const DATE_FORMAT = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "2-digit" });
  const NUMBER_FORMAT = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
  const CURRENCY_FORMAT = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
  const deepCopy = (value) => JSON.parse(JSON.stringify(value));
  const cloneSeed = () => {
    const seed = deepCopy(window.TRACKER_SEED || { records: [], prices: [] });
    seed.records ||= [];
    seed.prices ||= [];
    return seed;
  };
  const currentDate = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  };
  const currentMonth = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  };
  const monthDate = (month) => {
    const [year, part] = month.split("-").map(Number);
    return new Date(year, part - 1, 1);
  };
  const monthLabel = (month) => MONTH_FORMAT.format(monthDate(month));
  const dateLabel = (record) => record.date
    ? DATE_FORMAT.format(new Date(`${record.date}T00:00:00`))
    : monthLabel(record.month);
  const monthDays = (month) => {
    const [year, part] = month.split("-").map(Number);
    return new Date(year, part, 0).getDate();
  };
  const isValidMonth = (month) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  const isValidDate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(0);
    parsed.setFullYear(year, month - 1, day);
    return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day;
  };
  const recordDateKey = (record) => record.date || `${record.month}-01`;
  const totalUsage = (record) => {
    if (record.energy === "gas") return Number(record.amount);
    const interval = electricityInterval(record);
    return interval ? interval.p1 + interval.p2 + interval.p3 : 0;
  };
  const fmtUsage = (amount) => `${NUMBER_FORMAT.format(amount)} kWh`;
  const fmtCurrency = (amount) => CURRENCY_FORMAT.format(amount);
  const plainReading = (value) => String(Math.round(Number(value)));
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const newId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const refs = {
    status: document.querySelector("#storage-status"),
    dashboardLocation: document.querySelector("#dashboard-location"),
    dashboardEnergy: document.querySelector("#dashboard-energy"),
    trendRange: document.querySelector("#trend-range"),
    chartCaption: document.querySelector("#chart-caption"),
    recordCount: document.querySelector("#record-count"),
    chart: document.querySelector("#chart-container"),
    breakdown: document.querySelector("#location-breakdown"),
    recentRecords: document.querySelector("#recent-records"),
    allRecords: document.querySelector("#all-records"),
    recordsTotal: document.querySelector("#records-total"),
    emptyRecords: document.querySelector("#empty-records"),
    recordsLocationFilter: document.querySelector("#records-location-filter"),
    recordsEnergyFilter: document.querySelector("#records-energy-filter"),
    allPrices: document.querySelector("#all-prices"),
    pricesTotal: document.querySelector("#prices-total"),
    emptyPrices: document.querySelector("#empty-prices"),
    pricesLocationFilter: document.querySelector("#prices-location-filter"),
    toast: document.querySelector("#toast"),
    importFile: document.querySelector("#import-file"),
  };

  let state = cloneSeed();
  let toastTimer;
  let storageIssue = "";
  let supabase = null;

  if (window.KWHER_SUPABASE && window.supabase?.createClient) {
    supabase = window.supabase.createClient(
      window.KWHER_SUPABASE.url,
      window.KWHER_SUPABASE.anonKey,
    );
  }

  function validateState(candidate) {
    if (!candidate || !Array.isArray(candidate.records) || !Array.isArray(candidate.prices)) {
      throw new Error("The backup must contain records and prices lists.");
    }
    candidate.records = candidate.records.map((record) => {
      if (record.date === null) {
        const { date, ...recordWithoutNullDate } = record;
        return recordWithoutNullDate;
      }
      return record;
    });
    const validNumber = (value) => Number.isFinite(Number(value)) && Number(value) >= 0;
    for (const record of candidate.records) {
      if (!LOCATIONS.includes(record.location) || !["electricity", "gas"].includes(record.energy) || !isValidMonth(record.month)) {
        throw new Error("A record has an invalid location, energy type or month.");
      }
      if (record.date !== undefined
        && (!isValidDate(record.date) || record.date.slice(0, 7) !== record.month)) {
        throw new Error("A record has an invalid date or a date that does not match its month.");
      }
      if (record.location === "BLO" && record.energy === "gas") {
        throw new Error("Blo is electricity-only and cannot have gas records.");
      }
      const fields = record.energy === "gas" ? ["amount"] : ["p1", "p2", "p3"];
      if (fields.some((field) => !validNumber(record[field]))) {
        throw new Error("A record contains a missing or invalid consumption value.");
      }
      if (record.energy === "gas" && (record.previousM3 !== undefined || record.currentM3 !== undefined)) {
        if (![record.previousM3, record.currentM3].every(validNumber)
          || !validNumber(record.conversionFactor) || Number(record.conversionFactor) === 0
          || !validNumber(record.correctionFactor) || Number(record.correctionFactor) === 0
          || Number(record.currentM3) < Number(record.previousM3)) {
          throw new Error("A gas record has invalid meter readings or conversion factors.");
        }
      }
    }
    for (const price of candidate.prices) {
      if (!LOCATIONS.includes(price.location) || !["electricity", "gas"].includes(price.energy) || !isValidMonth(price.effectiveMonth)) {
        throw new Error("A price has an invalid location, energy type or effective month.");
      }
      if (price.location === "BLO" && price.energy === "gas") {
        throw new Error("Blo is electricity-only and cannot have gas prices.");
      }
      const fields = price.energy === "gas" ? ["unit"] : ["p1", "p2", "p3"];
      if (fields.some((field) => !validNumber(price[field])) || !validNumber(price.daily ?? 0)) {
        throw new Error("A price contains a missing or invalid amount.");
      }
      if (!validNumber(price.vatPercent ?? 21) || Number(price.vatPercent ?? 21) > 100) {
        throw new Error("A price contains an invalid VAT percentage.");
      }
    }
    return {
      records: candidate.records.map((record) => ({ ...record, id: String(record.id || newId()) })),
      prices: candidate.prices.map((price) => ({ ...price, id: String(price.id || newId()), daily: Number(price.daily || 0), vatPercent: Number(price.vatPercent ?? 21) })),
    };
  }

  function loadSavedState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      state = validateState(JSON.parse(raw));
    } catch (error) {
      storageIssue = `Could not load saved data: ${error.message}`;
      state = cloneSeed();
    }
  }

  function updateStorageStatus() {
    if (storageIssue) {
      refs.status.classList.add("error");
      refs.status.lastChild.textContent = storageIssue;
    } else {
      refs.status.classList.remove("error");
      refs.status.lastChild.textContent = supabase ? "Synced with shared tracker" : "Saved on this device";
    }
  }

  function persistState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      storageIssue = "";
      updateStorageStatus();
      syncStateToCloud();
      return true;
    } catch (error) {
      storageIssue = `Could not save data: ${error.message}`;
      updateStorageStatus();
      showToast(storageIssue, true);
      return false;
    }
  }

  async function loadCloudState() {
    if (!supabase) return false;
    try {
      const [recordsResult, pricesResult] = await Promise.all([
        supabase.from("records").select("*"),
        supabase.from("prices").select("*"),
      ]);
      if (recordsResult.error) throw recordsResult.error;
      if (pricesResult.error) throw pricesResult.error;
      const cloudRecords = recordsResult.data || [];
      const cloudPrices = pricesResult.data || [];
      if (cloudRecords.length || cloudPrices.length) {
        state = validateState({
          records: cloudRecords.map(({ updated_at, ...record }) => record),
          prices: cloudPrices.map(({ updated_at, ...price }) => price),
        });
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        storageIssue = "";
        return true;
      }
      await syncStateToCloud();
      return true;
    } catch (error) {
      storageIssue = `Cloud unavailable: ${error.message}`;
      return false;
    }
  }

  async function syncStateToCloud() {
    if (!supabase) return;
    try {
      const [cloudRecordsResult, cloudPricesResult] = await Promise.all([
        supabase.from("records").select("id"),
        supabase.from("prices").select("id"),
      ]);
      if (cloudRecordsResult.error) throw cloudRecordsResult.error;
      if (cloudPricesResult.error) throw cloudPricesResult.error;

      if (state.records.length) {
        const { error } = await supabase.from("records").upsert(state.records);
        if (error) throw error;
      }
      if (state.prices.length) {
        const { error } = await supabase.from("prices").upsert(state.prices);
        if (error) throw error;
      }

      const recordIds = new Set(state.records.map((record) => record.id));
      const removedRecordIds = (cloudRecordsResult.data || [])
        .map((record) => record.id)
        .filter((id) => !recordIds.has(id));
      if (removedRecordIds.length) {
        const { error } = await supabase.from("records").delete().in("id", removedRecordIds);
        if (error) throw error;
      }

      const priceIds = new Set(state.prices.map((price) => price.id));
      const removedPriceIds = (cloudPricesResult.data || [])
        .map((price) => price.id)
        .filter((id) => !priceIds.has(id));
      if (removedPriceIds.length) {
        const { error } = await supabase.from("prices").delete().in("id", removedPriceIds);
        if (error) throw error;
      }

      storageIssue = "";
      updateStorageStatus();
    } catch (error) {
      storageIssue = `Cloud sync failed: ${error.message}`;
      updateStorageStatus();
    }
  }

  function showToast(message, isError = false) {
    window.clearTimeout(toastTimer);
    refs.toast.textContent = message;
    refs.toast.classList.toggle("error", isError);
    refs.toast.classList.add("visible");
    toastTimer = window.setTimeout(() => refs.toast.classList.remove("visible"), 3400);
  }

  function getPrice(record) {
    return state.prices
      .filter((price) => price.location === record.location && price.energy === record.energy && price.effectiveMonth <= record.month)
      .sort((a, b) => b.effectiveMonth.localeCompare(a.effectiveMonth))[0];
  }

  function electricityInterval(record) {
    if (!record.date) return { p1: Number(record.p1), p2: Number(record.p2), p3: Number(record.p3) };
    const previous = state.records
      .filter((item) => item.location === record.location && item.energy === "electricity"
        && item.date && item.date < record.date)
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!previous) return null;
    const interval = {
      p1: Number(record.p1) - Number(previous.p1),
      p2: Number(record.p2) - Number(previous.p2),
      p3: Number(record.p3) - Number(previous.p3),
    };
    return Object.values(interval).some((value) => value < 0) ? null : interval;
  }

  function monthlyRecords(records, month) {
    const matching = records.filter((record) => record.month === month);
    const groups = new Map();
    for (const record of matching) {
      const key = `${record.location}:${record.energy}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    return [...groups.values()].flatMap((group) => {
      const dated = group.filter((record) => record.date);
      if (!dated.length) return group;
      const legacy = group.filter((record) => !record.date);
      const hasCalculatedUse = dated.some((record) =>
        record.energy === "gas" || electricityInterval(record) !== null);
      return hasCalculatedUse || !legacy.length ? dated : legacy;
    });
  }

  function monthlyUsage(records, month) {
    const measured = monthlyRecords(records, month).filter((record) =>
      record.energy === "gas" || !record.date || electricityInterval(record));
    return measured.length
      ? measured.reduce((sum, record) => sum + totalUsage(record), 0)
      : null;
  }

  function estimateCost(record) {
    const price = getPrice(record);
    if (!price) return null;
    const usageCost = (item, itemPrice) => {
      if (item.energy === "gas") return Number(item.amount) * Number(itemPrice.unit);
      const interval = electricityInterval(item);
      return interval
        ? interval.p1 * Number(itemPrice.p1)
          + interval.p2 * Number(itemPrice.p2)
          + interval.p3 * Number(itemPrice.p3)
        : 0;
    };
    const itemUsageCost = usageCost(record, price);
    const monthRecords = monthlyRecords(state.records, record.month)
      .filter((item) => item.location === record.location && item.energy === record.energy);
    const monthUsageCost = monthRecords.reduce((sum, item) => {
      const itemPrice = getPrice(item);
      return sum + (itemPrice ? usageCost(item, itemPrice) : 0);
    }, 0);
    const fixedCharge = Number(price.daily || 0) * monthDays(record.month);
    const fixedShare = monthUsageCost > 0
      ? fixedCharge * (itemUsageCost / monthUsageCost)
      : fixedCharge / monthRecords.length;
    return (itemUsageCost + fixedShare) * (1 + Number(price.vatPercent ?? 21) / 100);
  }

  function filteredRecords(location = "all", energy = "all") {
    return state.records.filter((record) =>
      (location === "all" || record.location === location)
      && (energy === "all" || record.energy === energy));
  }

  function sortRecords(records) {
    return [...records].sort((a, b) => recordDateKey(b).localeCompare(recordDateKey(a))
      || a.location.localeCompare(b.location)
      || a.energy.localeCompare(b.energy));
  }

  function recordDescription(record) {
    if (record.energy === "gas") {
      const readings = record.previousM3 !== undefined && record.currentM3 !== undefined
        ? ` <span class="muted-cell">(${NUMBER_FORMAT.format(record.previousM3)} → ${NUMBER_FORMAT.format(record.currentM3)} m³)</span>`
        : "";
      return `${fmtUsage(Number(record.amount))}${readings}`;
    }
    const interval = electricityInterval(record);
    if (record.date && !interval) return '<span class="muted-cell">Baseline counter reading</span>';
    const usage = interval || record;
    const details = `(P1 ${NUMBER_FORMAT.format(usage.p1)} · P2 ${NUMBER_FORMAT.format(usage.p2)} · P3 ${NUMBER_FORMAT.format(usage.p3)})`;
    const counters = record.date
      ? ` title="Counter totals: P1 ${NUMBER_FORMAT.format(record.p1)}, P2 ${NUMBER_FORMAT.format(record.p2)}, P3 ${NUMBER_FORMAT.format(record.p3)}"`
      : "";
    return `${fmtUsage(usage.p1 + usage.p2 + usage.p3)} <span class="muted-cell"${counters}>${details}</span>`;
  }

  function costDescription(record) {
    if (record.energy === "electricity" && record.date && !electricityInterval(record)) {
      return '<span class="muted-cell">Baseline reading</span>';
    }
    const amount = estimateCost(record);
    return amount === null ? '<span class="muted-cell">No price set</span>' : `<span class="table-primary">${escapeHtml(fmtCurrency(amount))}</span>`;
  }

  function recordRow(record, withActions) {
    const actions = withActions
      ? `<td><div class="action-buttons">
          <button class="icon-button" type="button" data-edit-record="${escapeHtml(record.id)}" aria-label="Edit record for ${escapeHtml(LOCATION_NAMES[record.location])}, ${escapeHtml(dateLabel(record))}">Edit</button>
          <button class="icon-button delete" type="button" data-delete-record="${escapeHtml(record.id)}" aria-label="Delete record for ${escapeHtml(LOCATION_NAMES[record.location])}, ${escapeHtml(dateLabel(record))}">×</button>
        </div></td>`
      : "";
    return `<tr>
      <td class="table-primary">${escapeHtml(dateLabel(record))}</td>
      <td><span class="location-tag">${escapeHtml(LOCATION_NAMES[record.location])}</span></td>
      <td><span class="energy-tag ${record.energy === "gas" ? "gas" : ""}">${escapeHtml(ENERGY_NAMES[record.energy])}</span></td>
      <td>${recordDescription(record)}</td>
      <td>${costDescription(record)}</td>${actions}
    </tr>`;
  }

  function drawChart(records) {
    if (!records.length) {
      refs.chartCaption.textContent = "No consumption records for this filter";
      refs.chart.innerHTML = '<div class="breakdown-empty">Add a monthly record to see your trend.</div>';
      return;
    }
    const sorted = sortRecords(records);
    const lastMonth = sorted[0].month;
    const firstRecordedMonth = sorted.at(-1).month;
    const [lastYear, lastMonthNumber] = lastMonth.split("-").map(Number);
    const [firstYear, firstMonthNumber] = firstRecordedMonth.split("-").map(Number);
    const endIndex = lastYear * 12 + lastMonthNumber - 1;
    const firstIndex = firstYear * 12 + firstMonthNumber - 1;
    const years = refs.trendRange.value === "all" ? null : Number(refs.trendRange.value);
    const monthCount = years === null ? endIndex - firstIndex + 1 : years * 12 + 1;
    const caption = years === null
      ? "All recorded months for the current filters"
      : `${years} ${years === 1 ? "year" : "years"} plus the matching month from ${years === 1 ? "last year" : `${years} years ago`}`;
    refs.chartCaption.textContent = caption;
    const months = [];
    for (let offset = monthCount - 1; offset >= 0; offset -= 1) {
      const date = new Date(lastYear, lastMonthNumber - 1 - offset, 1);
      months.push(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`);
    }
    const totals = months.map((monthValue) => monthlyUsage(records, monthValue));
    const width = 780;
    const height = 265;
    const left = 55;
    const right = 18;
    const top = 14;
    const bottom = 36;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const maximum = Math.max(1, ...totals.map((value) => value ?? 0));
    const step = 10 ** Math.floor(Math.log10(maximum / 4));
    const ceiling = Math.ceil(maximum / step) * step || 1;
    const ticks = Array.from({ length: 5 }, (_, i) => ceiling * (4 - i) / 4);
    const barSlotWidth = plotWidth / totals.length;
    const barWidth = Math.min(42, barSlotWidth * 0.72);
    const bars = totals.map((value, index) => ({
      x: left + barSlotWidth * index + (barSlotWidth - barWidth) / 2,
      centerX: left + barSlotWidth * (index + 0.5),
      y: top + plotHeight * (1 - value / ceiling),
      height: plotHeight * value / ceiling,
      value,
      hasUsage: totals[index] !== null,
      month: months[index],
    }));
    const grid = ticks.map((tick) => {
      const y = top + plotHeight * (1 - tick / ceiling);
      return `<g><line class="chart-grid" x1="${left}" x2="${width - right}" y1="${y}" y2="${y}"/>
        <text class="chart-axis-label" text-anchor="end" x="${left - 9}" y="${y + 3}">${escapeHtml(NUMBER_FORMAT.format(tick))}</text></g>`;
    }).join("");
    const labelEvery = Math.max(1, Math.ceil((bars.length - 1) / 6));
    const labels = bars.map((bar, index) => index % labelEvery === 0 || index === bars.length - 1
      ? `<text class="chart-axis-label" text-anchor="middle" x="${bar.centerX}" y="${height - 10}">${escapeHtml(monthLabel(bar.month))}</text>`
      : "").join("");
    const columns = bars.map((bar) => {
      const description = bar.hasUsage ? fmtUsage(bar.value) : "No calculated use yet";
      return `<rect class="chart-bar" x="${bar.x.toFixed(1)}" y="${bar.y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${bar.height.toFixed(1)}" rx="3"><title>${escapeHtml(monthLabel(bar.month))}: ${escapeHtml(description)}</title></rect>`;
    }).join("");
    const rangeDescription = years === null
      ? "all recorded months"
      : `${years} ${years === 1 ? "year" : "years"}, including the matching month from ${years === 1 ? "the previous year" : `${years} years earlier`}`;
    refs.chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Monthly consumption bar chart for ${escapeHtml(rangeDescription)}">
      ${grid}${columns}${labels}
    </svg>`;
  }

  function renderBreakdown(records) {
    const latestMonth = sortRecords(records)[0]?.month;
    if (!latestMonth) {
      refs.breakdown.innerHTML = '<div class="breakdown-empty">No data for this filter yet.</div>';
      return;
    }
    const byLocation = LOCATIONS.map((location) => ({
      location,
      amount: monthlyUsage(records.filter((record) => record.location === location), latestMonth),
    }));
    const maximum = Math.max(1, ...byLocation.map((item) => item.amount ?? 0));
    refs.breakdown.innerHTML = byLocation.map(({ location, amount }) => `
      <div class="breakdown-item">
        <span class="breakdown-name">${escapeHtml(LOCATION_NAMES[location])}</span>
        <span class="breakdown-track"><span class="breakdown-fill" style="width:${((amount ?? 0) / maximum) * 100}%"></span></span>
        <span class="breakdown-value">${escapeHtml(amount === null ? "—" : fmtUsage(amount))}</span>
      </div>`).join("");
    document.querySelector("#breakdown-caption").textContent = `Consumption by location · ${monthLabel(latestMonth)}`;
  }

  function renderMetrics(records) {
    const months = [...new Set(records.map((record) => record.month))].sort();
    const latestMonth = months.at(-1);
    const previousMonth = months.at(-2);
    const sumForMonth = (month) => monthlyUsage(records, month);
    const latestAmount = latestMonth ? sumForMonth(latestMonth) : null;
    const previousAmount = previousMonth ? sumForMonth(previousMonth) : null;
    const lastTwelve = months.slice(-12).map(sumForMonth).filter((amount) => amount !== null);
    const average = lastTwelve.length ? lastTwelve.reduce((a, b) => a + b, 0) / lastTwelve.length : null;
    const change = latestAmount !== null && previousAmount !== null && previousAmount !== 0
      ? ((latestAmount - previousAmount) / previousAmount) * 100
      : null;
    const latestRecords = latestMonth ? monthlyRecords(records, latestMonth) : [];
    const costs = latestRecords.map(estimateCost);
    const hasAllCosts = costs.length && costs.every((cost) => cost !== null);
    document.querySelector("#metric-latest").textContent = latestAmount === null ? "—" : fmtUsage(latestAmount);
    document.querySelector("#metric-latest-caption").textContent = latestMonth
      ? latestAmount === null ? `${monthLabel(latestMonth)} · need a prior counter reading` : monthLabel(latestMonth)
      : "No records for this filter";
    document.querySelector("#metric-average").textContent = average === null ? "—" : fmtUsage(average);
    const changeElement = document.querySelector("#metric-change");
    changeElement.classList.remove("positive", "negative");
    changeElement.textContent = change === null ? "—" : `${change > 0 ? "+" : ""}${NUMBER_FORMAT.format(change)}%`;
    changeElement.classList.toggle("positive", change > 0);
    changeElement.classList.toggle("negative", change < 0);
    document.querySelector("#metric-change-caption").textContent = previousMonth
      ? `${monthLabel(previousMonth)} → ${monthLabel(latestMonth)}`
      : "Need two months to compare";
    document.querySelector("#metric-cost").textContent = hasAllCosts
      ? fmtCurrency(costs.reduce((sum, cost) => sum + cost, 0))
      : latestRecords.length ? "Add a price" : "—";
    document.querySelector("#record-count").textContent = `${records.length} ${records.length === 1 ? "record" : "records"}`;
  }

  function renderDashboard() {
    const records = sortRecords(filteredRecords(refs.dashboardLocation.value, refs.dashboardEnergy.value));
    renderMetrics(records);
    drawChart(records);
    renderBreakdown(records);
    refs.recentRecords.innerHTML = sortRecords(records).slice(0, 6).map((record) => recordRow(record, false)).join("");
  }

  function renderRecords() {
    const filtered = sortRecords(filteredRecords(refs.recordsLocationFilter.value, refs.recordsEnergyFilter.value));
    refs.recordsTotal.textContent = `${filtered.length} ${filtered.length === 1 ? "record" : "records"}`;
    refs.allRecords.innerHTML = filtered.map((record) => recordRow(record, true)).join("");
    refs.emptyRecords.hidden = filtered.length > 0;
  }

  function priceUnitDescription(price) {
    if (price.energy === "gas") return `${NUMBER_FORMAT.format(price.unit)} €/kWh`;
    return `P1 ${NUMBER_FORMAT.format(price.p1)} · P2 ${NUMBER_FORMAT.format(price.p2)} · P3 ${NUMBER_FORMAT.format(price.p3)}`;
  }

  function renderPrices() {
    const location = refs.pricesLocationFilter.value;
    const prices = [...state.prices]
      .filter((price) => location === "all" || price.location === location)
      .sort((a, b) => b.effectiveMonth.localeCompare(a.effectiveMonth)
        || a.location.localeCompare(b.location)
        || a.energy.localeCompare(b.energy));
    refs.pricesTotal.textContent = `${prices.length} ${prices.length === 1 ? "price change" : "price changes"}`;
    refs.allPrices.innerHTML = prices.map((price) => `<tr>
      <td class="table-primary">${escapeHtml(monthLabel(price.effectiveMonth))}</td>
      <td><span class="location-tag">${escapeHtml(LOCATION_NAMES[price.location])}</span></td>
      <td><span class="energy-tag ${price.energy === "gas" ? "gas" : ""}">${escapeHtml(ENERGY_NAMES[price.energy])}</span></td>
      <td>${escapeHtml(priceUnitDescription(price))}</td>
      <td>${escapeHtml(`${NUMBER_FORMAT.format(price.daily || 0)} €/day`)}</td>
      <td>${escapeHtml(`${NUMBER_FORMAT.format(price.vatPercent ?? 21)} %`)}</td>
      <td><div class="action-buttons">
        <button class="icon-button" type="button" data-edit-price="${escapeHtml(price.id)}" aria-label="Edit ${escapeHtml(ENERGY_NAMES[price.energy])} price for ${escapeHtml(LOCATION_NAMES[price.location])}">Edit</button>
        <button class="icon-button delete" type="button" data-delete-price="${escapeHtml(price.id)}" aria-label="Delete ${escapeHtml(ENERGY_NAMES[price.energy])} price for ${escapeHtml(LOCATION_NAMES[price.location])}">×</button>
      </div></td>
    </tr>`).join("");
    refs.emptyPrices.hidden = prices.length > 0;
  }

  function renderAll() {
    renderDashboard();
    renderRecords();
    renderPrices();
    updateStorageStatus();
  }

  function setView(name) {
    document.querySelectorAll(".view").forEach((view) => {
      view.hidden = view.id !== `view-${name}`;
    });
    document.querySelectorAll(".nav-link").forEach((button) => {
      const active = button.dataset.view === name;
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    if (name === "records") renderRecords();
    if (name === "prices") renderPrices();
  }

  function setGasOption(select, visible) {
    let option = select.querySelector('option[value="gas"]');
    if (visible && !option) {
      option = document.createElement("option");
      option.value = "gas";
      option.textContent = "Gas";
      const electricityOption = select.querySelector('option[value="electricity"]');
      if (electricityOption) electricityOption.after(option);
      else select.append(option);
    } else if (!visible && option) {
      if (select.value === "gas") select.value = select.querySelector('option[value="electricity"]')?.value || select.options[0]?.value;
      option.remove();
    }
  }

  function configureEnergyFields(locationSelect, energySelect, electricityFields, gasFields) {
    const gasAvailable = locationSelect.value !== "BLO";
    setGasOption(energySelect, gasAvailable);
    const isGas = energySelect.value === "gas";
    electricityFields.hidden = isGas;
    gasFields.hidden = !isGas;
    electricityFields.querySelectorAll("input").forEach((input) => { input.required = !isGas; });
    gasFields.querySelectorAll("input").forEach((input) => {
      if (input.type !== "hidden") input.required = isGas;
    });
  }

  function configureRecordFields() {
    const location = document.querySelector("#record-location").value;
    configureEnergyFields(document.querySelector("#record-location"), document.querySelector("#record-energy"), document.querySelector("#electricity-fields"), document.querySelector("#gas-fields"));
    document.querySelector("#record-form-description").textContent = location === "BLO"
      ? "Enter cumulative electricity counter readings by time band."
      : "Enter electricity counter readings or gas meter readings.";
    document.querySelector("#record-form-note").textContent = location === "BLO"
      ? "Monthly use is calculated from changes between dated counter readings; the latest reading in each month determines its total. The first reading is a baseline. A same-date entry updates the existing reading."
      : "Electricity use is calculated from counter changes; gas use from m³ readings and bill factors. Monthly reports use the latest reading in each month. A same-date entry updates it.";
    updateLastReadingHint();
    updateElectricityCalculated();
  }

  function updateLastReadingHint() {
    const location = document.querySelector("#record-location").value;
    const energy = document.querySelector("#record-energy").value;
    const editingId = document.querySelector("#record-id").value;
    const latest = state.records
      .filter((record) => record.location === location && record.energy === energy && record.id !== editingId)
      .sort((a, b) => recordDateKey(b).localeCompare(recordDateKey(a)))[0];
    const hint = document.querySelector("#record-last-reading");
    const electricityInputs = ["#record-p1", "#record-p2", "#record-p3"].map((selector) => document.querySelector(selector));
    const gasPrevious = document.querySelector("#record-gas-previous");
    const gasCurrent = document.querySelector("#record-gas-current");

    electricityInputs.forEach((input, index) => { input.placeholder = ""; });
    gasPrevious.value = "";
    gasCurrent.placeholder = "";
    if (!latest) {
      hint.textContent = `No previous ${energy} reading entered for ${LOCATION_NAMES[location]} yet.`;
      if (energy === "gas") {
        gasPrevious.value = "0";
        gasCurrent.placeholder = "0";
      }
      return;
    }
    if (energy === "gas") {
      const editingRecord = editingId ? state.records.find((record) => record.id === editingId) : null;
      if (editingRecord?.previousM3 !== undefined) {
        hint.textContent = `Previous reading for ${LOCATION_NAMES[location]}: ${plainReading(editingRecord.previousM3)} m³`;
        gasPrevious.value = String(editingRecord.previousM3);
        gasCurrent.placeholder = plainReading(editingRecord.previousM3);
        return;
      }
      const current = latest.currentM3 !== undefined ? latest.currentM3 : latest.amount;
      if (latest.currentM3 === undefined) {
        hint.textContent = `Last entered gas use for ${LOCATION_NAMES[location]}: ${plainReading(current)} kWh`;
        gasPrevious.value = "0";
        gasCurrent.placeholder = "0";
        return;
      }
      hint.textContent = `Last entered reading for ${LOCATION_NAMES[location]}: ${plainReading(current)} m³`;
      gasPrevious.value = String(latest.currentM3);
      gasCurrent.placeholder = plainReading(latest.currentM3);
      return;
    }
    hint.textContent = `Last entered reading for ${LOCATION_NAMES[location]}: P1 ${plainReading(latest.p1)} P2 ${plainReading(latest.p2)} P3 ${plainReading(latest.p3)} kWh`;
    electricityInputs.forEach((input, index) => { input.placeholder = plainReading(latest[`p${index + 1}`]); });
  }

  function configureDashboardFilters() {
    const electricityOnly = refs.dashboardLocation.value === "BLO";
    const energyLabel = document.querySelector('label[for="dashboard-energy"]');
    if (electricityOnly && refs.dashboardEnergy.value !== "electricity") refs.dashboardEnergy.value = "electricity";
    setGasOption(refs.dashboardEnergy, !electricityOnly);
    const allOption = refs.dashboardEnergy.querySelector('option[value="all"]');
    if (electricityOnly) allOption?.remove();
    else if (!allOption) {
      const option = document.createElement("option");
      option.value = "all";
      option.textContent = "Electricity + gas";
      refs.dashboardEnergy.insertBefore(option, refs.dashboardEnergy.firstChild);
    }
    refs.dashboardEnergy.hidden = electricityOnly;
    energyLabel.hidden = electricityOnly;
    refs.dashboardEnergy.disabled = electricityOnly;
  }

  function configureRecordsFilters() {
    const electricityOnly = refs.recordsLocationFilter.value === "BLO";
    if (electricityOnly && refs.recordsEnergyFilter.value !== "electricity") refs.recordsEnergyFilter.value = "electricity";
    setGasOption(refs.recordsEnergyFilter, !electricityOnly);
    refs.recordsEnergyFilter.hidden = electricityOnly;
  }

  function latestGasRecord(location, date, hasReadings = false) {
    const month = date.slice(0, 7);
    return state.records
      .filter((record) => record.location === location && record.energy === "gas"
        && (record.date ? record.date < date : record.month < month)
        && (!hasReadings || (record.currentM3 !== undefined && record.conversionFactor !== undefined)))
      .sort((a, b) => recordDateKey(b).localeCompare(recordDateKey(a)))[0];
  }

  function latestElectricityRecord(location, date, direction = "previous") {
    return state.records
      .filter((record) => record.location === location && record.energy === "electricity"
        && record.date && (direction === "previous" ? record.date < date : record.date > date))
      .sort((a, b) => direction === "previous"
        ? b.date.localeCompare(a.date)
        : a.date.localeCompare(b.date))[0];
  }

  function updateElectricityCalculated() {
    const date = document.querySelector("#record-date").value;
    const location = document.querySelector("#record-location").value;
    const inputs = ["#record-p1", "#record-p2", "#record-p3"].map((selector) => document.querySelector(selector));
    const preview = document.querySelector("#electricity-calculated");
    const previous = date ? latestElectricityRecord(location, date) : null;
    if (!date) {
      const id = document.querySelector("#record-id").value;
      const legacy = state.records.find((record) => record.id === id && !record.date);
      preview.textContent = legacy
        ? "Imported history contains monthly use, not a dated counter reading."
        : "Select a reading date to calculate use.";
      inputs.forEach((input) => { input.setCustomValidity(""); });
      return;
    }
    if (!previous) {
      preview.textContent = "First reading is a baseline. Add an earlier dated reading to calculate this month's full use.";
      inputs.forEach((input) => { input.setCustomValidity(""); });
      return;
    }
    const labels = ["P1", "P2", "P3"];
    const differences = inputs.map((input, index) => Number(input.value) - Number(previous[`p${index + 1}`]));
    const next = latestElectricityRecord(location, date, "next");
    inputs.forEach((input, index) => {
      const message = differences[index] < 0
        ? `${labels[index]} counter total cannot be lower than the previous reading.`
        : next && Number(next[`p${index + 1}`]) < Number(input.value)
          ? `${labels[index]} counter total cannot exceed the later reading.`
          : "";
      input.setCustomValidity(message);
    });
    if (differences.some((value) => value < 0)
      || (next && inputs.some((input, index) => Number(next[`p${index + 1}`]) < Number(input.value)))) {
      preview.textContent = "Counter totals must increase in date order.";
      return;
    }
    preview.textContent = `Since previous reading: ${fmtUsage(differences.reduce((sum, value) => sum + value, 0))}`;
  }

  function updateGasCalculated() {
    const previousInput = document.querySelector("#record-gas-previous");
    const currentInput = document.querySelector("#record-gas-current");
    const factorInput = document.querySelector("#record-gas-factor");
    const correctionInput = document.querySelector("#record-gas-correction");
    const preview = document.querySelector("#gas-calculated");
    const previous = Number(previousInput.value);
    const current = Number(currentInput.value);
    const factor = Number(factorInput.value);
    const correction = Number(correctionInput.value);
    currentInput.setCustomValidity(currentInput.value && previousInput.value && current < previous
      ? "The current meter reading must be at least the previous reading."
      : "");
    if (!previousInput.value || !currentInput.value || !factorInput.value || !correctionInput.value || current < previous) {
      preview.textContent = current < previous ? "Current reading must not be lower than previous." : "Calculated gas use: enter readings.";
      return;
    }
    const amount = (current - previous) * factor * correction;
    preview.textContent = `Calculated gas use: ${fmtUsage(amount)}`;
  }

  function prefillGasReadings(clearCurrent = false) {
    if (document.querySelector("#record-id").value) {
      updateGasCalculated();
      return;
    }
    const location = document.querySelector("#record-location").value;
    const date = document.querySelector("#record-date").value || currentDate();
    const priorReading = latestGasRecord(location, date, true);
    const priorFactors = priorReading;
    const previousInput = document.querySelector("#record-gas-previous");
    const currentInput = document.querySelector("#record-gas-current");
    const previousReading = priorReading?.currentM3 ?? 0;
    previousInput.value = String(previousReading);
    currentInput.placeholder = plainReading(previousReading);
    if (clearCurrent) currentInput.value = "";
    document.querySelector("#record-gas-factor").value = priorFactors?.conversionFactor ?? 11.5;
    document.querySelector("#record-gas-correction").value = priorFactors?.correctionFactor ?? 1;
    updateGasCalculated();
  }

  function resetRecordForm() {
    document.querySelector("#record-form").reset();
    document.querySelector("#record-id").value = "";
    document.querySelector("#record-date").value = currentDate();
    document.querySelector("#record-date").required = true;
    document.querySelector("#record-form-title").textContent = "Add a record";
    document.querySelector("#cancel-record-edit").hidden = true;
    configureRecordFields();
    prefillGasReadings();
  }

  function editRecord(id) {
    const record = state.records.find((item) => item.id === id);
    if (!record) return;
    document.querySelector("#record-id").value = record.id;
    document.querySelector("#record-location").value = record.location;
    document.querySelector("#record-energy").value = record.energy;
    document.querySelector("#record-date").value = record.date || "";
    document.querySelector("#record-date").required = Boolean(record.date);
    if (record.energy === "gas") {
      document.querySelector("#record-gas-previous").value = record.previousM3 ?? 0;
      document.querySelector("#record-gas-current").value = record.currentM3 ?? "";
      document.querySelector("#record-gas-current").placeholder = plainReading(record.previousM3 ?? 0);
      const priorGas = latestGasRecord(record.location, record.date || `${record.month}-01`, true);
      document.querySelector("#record-gas-factor").value = record.conversionFactor ?? priorGas?.conversionFactor ?? 11.5;
      document.querySelector("#record-gas-correction").value = record.correctionFactor ?? priorGas?.correctionFactor ?? 1;
    } else {
      document.querySelector("#record-p1").value = record.p1;
      document.querySelector("#record-p2").value = record.p2;
      document.querySelector("#record-p3").value = record.p3;
    }
    document.querySelector("#record-form-title").textContent = "Edit record";
    document.querySelector("#cancel-record-edit").hidden = false;
    configureRecordFields();
    updateGasCalculated();
    setView("records");
    document.querySelector("#record-form").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function resetPriceForm() {
    document.querySelector("#price-form").reset();
    document.querySelector("#price-id").value = "";
    document.querySelector("#price-month").value = currentMonth();
    document.querySelector("#price-vat").value = "21";
    document.querySelector("#price-form-title").textContent = "Add a price";
    document.querySelector("#cancel-price-edit").hidden = true;
    configureEnergyFields(document.querySelector("#price-location"), document.querySelector("#price-energy"), document.querySelector("#electricity-price-fields"), document.querySelector("#gas-price-fields"));
  }

  function editPrice(id) {
    const price = state.prices.find((item) => item.id === id);
    if (!price) return;
    document.querySelector("#price-id").value = price.id;
    document.querySelector("#price-location").value = price.location;
    document.querySelector("#price-energy").value = price.energy;
    document.querySelector("#price-month").value = price.effectiveMonth;
    document.querySelector("#price-daily").value = price.daily || 0;
    document.querySelector("#price-vat").value = price.vatPercent ?? 21;
    if (price.energy === "gas") document.querySelector("#price-unit").value = price.unit;
    else {
      document.querySelector("#price-p1").value = price.p1;
      document.querySelector("#price-p2").value = price.p2;
      document.querySelector("#price-p3").value = price.p3;
    }
    document.querySelector("#price-form-title").textContent = "Edit a price";
    document.querySelector("#cancel-price-edit").hidden = false;
    configureEnergyFields(document.querySelector("#price-location"), document.querySelector("#price-energy"), document.querySelector("#electricity-price-fields"), document.querySelector("#gas-price-fields"));
    setView("prices");
    document.querySelector("#price-form").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function saveRecord(event) {
    event.preventDefault();
    const energy = document.querySelector("#record-energy").value;
    const dateInput = document.querySelector("#record-date");
    const date = dateInput.value;
    const id = document.querySelector("#record-id").value;
    const existingRecord = state.records.find((item) => item.id === id);
    if (date && !isValidDate(date)) {
      showToast("Enter a valid reading date.", true);
      return;
    }
    if (!date && (!existingRecord || existingRecord.date)) {
      showToast("Enter a reading date.", true);
      return;
    }
    const month = date ? date.slice(0, 7) : existingRecord.month;
    const location = document.querySelector("#record-location").value;
    if (location === "BLO" && energy === "gas") {
      showToast("Blo is electricity-only.", true);
      return;
    }
    const previousM3 = Number(document.querySelector("#record-gas-previous").value);
    const currentM3 = Number(document.querySelector("#record-gas-current").value);
    const conversionFactor = Number(document.querySelector("#record-gas-factor").value);
    const correctionFactor = Number(document.querySelector("#record-gas-correction").value);
    if (energy === "gas" && currentM3 < previousM3) {
      showToast("The current gas reading must not be lower than the previous reading.", true);
      return;
    }
    const p1 = Number(document.querySelector("#record-p1").value);
    const p2 = Number(document.querySelector("#record-p2").value);
    const p3 = Number(document.querySelector("#record-p3").value);
    if (energy === "electricity" && date) {
      const previous = latestElectricityRecord(location, date);
      const next = latestElectricityRecord(location, date, "next");
      const counters = [p1, p2, p3];
      if (previous && counters.some((value, index) => value < Number(previous[`p${index + 1}`]))) {
        showToast("Electricity counter totals cannot be lower than the previous dated reading.", true);
        return;
      }
      if (next && counters.some((value, index) => value > Number(next[`p${index + 1}`]))) {
        showToast("This reading cannot exceed a later dated electricity counter reading.", true);
        return;
      }
    }
    const record = {
      id: id || newId(),
      location,
      energy,
      month,
      ...(date ? { date } : {}),
      ...(energy === "gas"
        ? {
          previousM3,
          currentM3,
          conversionFactor,
          correctionFactor,
          amount: Number(((currentM3 - previousM3) * conversionFactor * correctionFactor).toFixed(2)),
        }
        : {
          p1,
          p2,
          p3,
        }),
    };
    const duplicate = date && state.records.find((item) => item.location === record.location
      && item.energy === record.energy && item.date === date && item.id !== record.id);
    state.records = state.records.filter((item) => item.id !== record.id && item.id !== duplicate?.id);
    state.records.push(record);
    const saved = persistState();
    renderAll();
    resetRecordForm();
    if (saved) showToast(duplicate ? "Existing date updated." : "Record saved.");
  }

  function savePrice(event) {
    event.preventDefault();
    const energy = document.querySelector("#price-energy").value;
    const price = {
      id: document.querySelector("#price-id").value || newId(),
      location: document.querySelector("#price-location").value,
      energy,
      effectiveMonth: document.querySelector("#price-month").value,
      daily: Number(document.querySelector("#price-daily").value || 0),
      vatPercent: Number(document.querySelector("#price-vat").value || 21),
      ...(energy === "gas"
        ? { unit: Number(document.querySelector("#price-unit").value) }
        : {
          p1: Number(document.querySelector("#price-p1").value),
          p2: Number(document.querySelector("#price-p2").value),
          p3: Number(document.querySelector("#price-p3").value),
        }),
    };
    const duplicate = state.prices.find((item) => item.location === price.location
      && item.energy === price.energy && item.effectiveMonth === price.effectiveMonth && item.id !== price.id);
    state.prices = state.prices.filter((item) => item.id !== price.id && item.id !== duplicate?.id);
    state.prices.push(price);
    const saved = persistState();
    renderAll();
    resetPriceForm();
    if (saved) showToast(duplicate ? "Price for that effective month updated." : "Price change saved.");
  }

  function deleteRecord(id) {
    const record = state.records.find((item) => item.id === id);
    if (!record || !window.confirm(`Delete the ${dateLabel(record)} ${ENERGY_NAMES[record.energy].toLowerCase()} record for ${LOCATION_NAMES[record.location]}?`)) return;
    state.records = state.records.filter((item) => item.id !== id);
    const saved = persistState();
    renderAll();
    if (saved) showToast("Record deleted.");
  }

  function deletePrice(id) {
    const price = state.prices.find((item) => item.id === id);
    if (!price || !window.confirm(`Delete the ${monthLabel(price.effectiveMonth)} price for ${LOCATION_NAMES[price.location]}?`)) return;
    state.prices = state.prices.filter((item) => item.id !== id);
    const saved = persistState();
    renderAll();
    if (saved) showToast("Price change deleted.");
  }

  function exportBackup() {
    let url;
    try {
      const blob = new Blob([JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...state }, null, 2)], { type: "application/json" });
      url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `home-energy-backup-${currentMonth()}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Backup downloaded.");
    } catch (error) {
      if (url) URL.revokeObjectURL(url);
      showToast(`Could not export backup: ${error.message}`, true);
    }
  }

  async function importBackup(file) {
    if (!file) return;
    try {
      const imported = validateState(JSON.parse(await file.text()));
      if (!window.confirm(`Replace your current data with ${imported.records.length} records and ${imported.prices.length} prices from this backup?`)) return;
      state = imported;
      const saved = persistState();
      renderAll();
      resetRecordForm();
      resetPriceForm();
      if (saved) showToast("Backup restored.");
    } catch (error) {
      showToast(`Could not import backup: ${error.message}`, true);
    } finally {
      refs.importFile.value = "";
    }
  }

  document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => setView(button.dataset.view)));
  document.querySelectorAll("[data-view-link]").forEach((link) => link.addEventListener("click", (event) => {
    event.preventDefault();
    setView(link.dataset.viewLink);
  }));
  document.querySelectorAll("[data-open-records]").forEach((button) => button.addEventListener("click", () => {
    resetRecordForm();
    setView("records");
    document.querySelector("#record-form").scrollIntoView({ behavior: "smooth", block: "start" });
  }));
  refs.dashboardLocation.addEventListener("change", () => {
    configureDashboardFilters();
    renderDashboard();
  });
  refs.dashboardEnergy.addEventListener("change", renderDashboard);
  refs.trendRange.addEventListener("change", renderDashboard);
  refs.recordsLocationFilter.addEventListener("change", () => {
    configureRecordsFilters();
    renderRecords();
  });
  refs.recordsEnergyFilter.addEventListener("change", renderRecords);
  refs.pricesLocationFilter.addEventListener("change", renderPrices);
  document.querySelector("#record-location").addEventListener("change", () => {
    configureRecordFields();
    prefillGasReadings(true);
  });
  document.querySelector("#record-energy").addEventListener("change", () => {
    configureRecordFields();
    prefillGasReadings();
  });
  document.querySelector("#record-date").addEventListener("change", () => {
    prefillGasReadings(true);
    updateElectricityCalculated();
  });
  ["#record-p1", "#record-p2", "#record-p3"].forEach((selector) =>
    document.querySelector(selector).addEventListener("input", updateElectricityCalculated));
  ["#record-gas-current", "#record-gas-factor", "#record-gas-correction"].forEach((selector) =>
    document.querySelector(selector).addEventListener("input", updateGasCalculated));
  document.querySelector("#price-location").addEventListener("change", () =>
    configureEnergyFields(document.querySelector("#price-location"), document.querySelector("#price-energy"), document.querySelector("#electricity-price-fields"), document.querySelector("#gas-price-fields")));
  document.querySelector("#price-energy").addEventListener("change", () =>
    configureEnergyFields(document.querySelector("#price-location"), document.querySelector("#price-energy"), document.querySelector("#electricity-price-fields"), document.querySelector("#gas-price-fields")));
  document.querySelector("#record-form").addEventListener("submit", saveRecord);
  document.querySelector("#price-form").addEventListener("submit", savePrice);
  document.querySelector("#cancel-record-edit").addEventListener("click", resetRecordForm);
  document.querySelector("#cancel-price-edit").addEventListener("click", resetPriceForm);
  refs.allRecords.addEventListener("click", (event) => {
    const edit = event.target.closest("[data-edit-record]");
    const remove = event.target.closest("[data-delete-record]");
    if (edit) editRecord(edit.dataset.editRecord);
    if (remove) deleteRecord(remove.dataset.deleteRecord);
  });
  refs.allPrices.addEventListener("click", (event) => {
    const edit = event.target.closest("[data-edit-price]");
    const remove = event.target.closest("[data-delete-price]");
    if (edit) editPrice(edit.dataset.editPrice);
    if (remove) deletePrice(remove.dataset.deletePrice);
  });
  document.querySelector("#export-button").addEventListener("click", exportBackup);
  document.querySelector("#import-button").addEventListener("click", () => refs.importFile.click());
  refs.importFile.addEventListener("change", () => importBackup(refs.importFile.files[0]));

  async function initialize() {
    loadSavedState();
    await loadCloudState();
    configureDashboardFilters();
    configureRecordsFilters();
    resetRecordForm();
    resetPriceForm();
    renderAll();
    updateStorageStatus();
  }

  initialize();
})();
