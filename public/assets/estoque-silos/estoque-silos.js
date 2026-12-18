const tonnesFormat = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});
const integerFormat = new Intl.NumberFormat("pt-BR");
const storageBodyHeightPercent = 64.8;
const firebaseDatabaseUrl = "https://agtl-painel-a-vista-default-rtdb.firebaseio.com";
const refreshIntervalMs = 15 * 60 * 1000;
const yearSelect = document.querySelector("#stock-year");
const historyDateFrom = document.querySelector("#history-date-from");
const historyDateTo = document.querySelector("#history-date-to");
const historySilo = document.querySelector("#history-silo");
const historyProduct = document.querySelector("#history-product");
const clearHistoryFiltersButton = document.querySelector("#history-clear-filters");
const errorElement = document.querySelector("#stock-error");
const historyStatus = document.querySelector("#stock-history-status");
const historyRows = document.querySelector("#stock-history-rows");
let currentHistoryData = null;

function formatTonnes(kilograms) {
  return tonnesFormat.format(kilograms / 1000);
}

function formatDate(date) {
  return date ? date.split("-").reverse().join("/") : "---";
}

function productClass(product) {
  if (product === "SOJA") {
    return "soybean";
  }
  if (product === "MILHO") {
    return "maize";
  }
  if (product === "SORGO") {
    return "sorghum";
  }
  return "";
}

function renderSilos(data) {
  for (const silo of ["A", "B", "C"]) {
    const record = data.silos[silo];
    const card = document.querySelector(`[aria-labelledby="silo-${silo.toLowerCase()}-title"]`);
    const product = record?.produto || null;
    const kilograms = record?.sd_atual ?? 0;
    const capacityKilograms = Number(card.dataset.capacityTonnes) * 1000;
    const percentage = Math.max(0, Math.min(100, (kilograms / capacityKilograms) * 100));
    const fill = card.querySelector(".grain-fill");
    fill.classList.remove("maize", "soybean", "sorghum");
    if (product) {
      fill.classList.add(productClass(product));
    }
    const fillHeight = percentage * storageBodyHeightPercent / 100;
    fill.style.setProperty("--fill-height", `${fillHeight}%`);
    card.querySelector(".stock-overlay").textContent =
      `${formatTonnes(kilograms)} ton (${integerFormat.format(percentage)}%)`;
    document.querySelector(`#silo-${silo.toLowerCase()}-product`).textContent =
      product || "VAZIO";

    const cleaningDate = record?.ultima_limpeza || null;
    const elapsedDays = cleaningDate && record?.data
      ? Math.max(0, Math.floor(
        (Date.parse(`${record.data}T00:00:00Z`) - Date.parse(`${cleaningDate}T00:00:00Z`))
          / 86400000,
      ))
      : null;
    document.querySelector(`#silo-${silo.toLowerCase()}-cleaning-date`).textContent =
      formatDate(cleaningDate);
    document.querySelector(`#silo-${silo.toLowerCase()}-cleaning-days`).textContent =
      elapsedDays === null ? "---" : String(elapsedDays);
  }
  document.querySelector("#updated-at").textContent = data.atualizadoEm
    ? new Date(data.atualizadoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })
    : "---";
}

function appendCell(row, value) {
  const cell = document.createElement("td");
  cell.textContent = value;
  row.append(cell);
}

function renderHistory(data) {
  historyRows.replaceChildren();
  if (historyDateFrom.value && historyDateTo.value && historyDateFrom.value > historyDateTo.value) {
    historyStatus.textContent = "A data inicial não pode ser posterior à data final.";
    return;
  }

  const filteredRecords = data.registros.filter((record) => {
    if (historyDateFrom.value && record.data < historyDateFrom.value) {
      return false;
    }
    if (historyDateTo.value && record.data > historyDateTo.value) {
      return false;
    }
    if (historySilo.value && record.silo !== historySilo.value) {
      return false;
    }
    if (historyProduct.value === "VAZIO" && record.produto) {
      return false;
    }
    if (
      historyProduct.value
      && historyProduct.value !== "VAZIO"
      && record.produto !== historyProduct.value
    ) {
      return false;
    }
    return true;
  });

  const sortedRecords = [...filteredRecords].sort((first, second) =>
    second.data.localeCompare(first.data)
    || first.silo.localeCompare(second.silo),
  );
  for (const record of sortedRecords) {
    const row = document.createElement("tr");
    appendCell(row, formatDate(record.data));
    appendCell(row, record.silo);
    appendCell(row, record.produto || "VAZIO");
    appendCell(row, formatTonnes(record.sd_anterior));
    appendCell(row, formatTonnes(record.descargas));
    appendCell(row, formatTonnes(record.embarques));
    appendCell(row, formatTonnes(record.sd_atual));
    historyRows.append(row);
  }
  if (data.registros.length === 0) {
    historyStatus.textContent = `Não há registros de estoque para ${data.ano}.`;
  } else if (filteredRecords.length === 0) {
    historyStatus.textContent = "Nenhum registro corresponde aos filtros selecionados.";
  } else {
    historyStatus.textContent =
      `Exibindo ${filteredRecords.length} de ${data.registros.length} registro(s) em ${data.ano}; `
      + "valores convertidos de kg para toneladas.";
  }
}

async function loadYear(year) {
  errorElement.hidden = true;
  historyStatus.textContent = `Carregando estoque de ${year}...`;
  try {
    const response = await fetch(
      `${firebaseDatabaseUrl}/dashboards/estoque_por_silos/${year}.json`,
      { cache: "no-store" },
    );
    if (!response.ok) {
      throw new Error(`Não foi possível consultar o estoque de ${year} no Firebase (HTTP ${response.status}).`);
    }
    const data = await response.json();
    if (data === null) {
      throw new Error(`Não há JSON de estoque publicado em /dashboards/estoque_por_silos/${year}.`);
    }
    if (
      data.ano !== Number(year)
      || !Array.isArray(data.registros)
      || !data.silos
    ) {
      throw new Error(`O JSON de estoque por silos para ${year} está inválido.`);
    }
    renderSilos(data);
    currentHistoryData = data;
    renderHistory(data);
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    historyStatus.textContent = "Os dados não puderam ser carregados.";
  }
}

async function loadAvailableYears() {
  try {
    const response = await fetch(
      `${firebaseDatabaseUrl}/dashboards/estoque_por_silos/anos.json`,
      { cache: "no-store" },
    );
    if (!response.ok) {
      throw new Error(`Não foi possível consultar os anos de estoque no Firebase (HTTP ${response.status}).`);
    }
    const result = await response.json();
    if (
      !result
      || !Array.isArray(result.anos)
      || result.anos.some((year) => !Number.isInteger(year) || year < 2000 || year > 2100)
    ) {
      throw new Error("O índice de anos do estoque por silos no Firebase está inválido.");
    }
    yearSelect.replaceChildren();
    for (const year of result.anos) {
      yearSelect.add(new Option(String(year), String(year)));
    }
    if (result.anos.length === 0) {
      throw new Error("Nenhum JSON anual de estoque por silos foi gerado.");
    }
    const currentYear = String(new Date().getFullYear());
    yearSelect.value = result.anos.includes(Number(currentYear))
      ? currentYear
      : String(result.anos[0]);
    await loadYear(yearSelect.value);
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    historyStatus.textContent = "Os dados não puderam ser carregados.";
  }
}

yearSelect.addEventListener("change", () => {
  historyDateFrom.value = "";
  historyDateTo.value = "";
  historySilo.value = "";
  historyProduct.value = "";
  void loadYear(yearSelect.value);
});
for (const filter of [historyDateFrom, historyDateTo, historySilo, historyProduct]) {
  filter.addEventListener("change", () => {
    if (currentHistoryData) {
      renderHistory(currentHistoryData);
    }
  });
}
clearHistoryFiltersButton.addEventListener("click", () => {
  historyDateFrom.value = "";
  historyDateTo.value = "";
  historySilo.value = "";
  historyProduct.value = "";
  if (currentHistoryData) {
    renderHistory(currentHistoryData);
  }
});
void loadAvailableYears();
setInterval(() => {
  if (yearSelect.value) {
    void loadYear(yearSelect.value);
  }
}, refreshIntervalMs);
