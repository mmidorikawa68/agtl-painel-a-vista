const tonnesFormat = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});
const productNames = new Map([
  ["SOJA", "Soja"],
  ["MILHO", "Milho"],
  ["SORGO", "Sorgo"],
]);
const rowsElement = document.querySelector("#client-stock-rows");
const summaryElement = document.querySelector("#stock-summary");
const referenceDateElement = document.querySelector("#reference-date");
const errorElement = document.querySelector("#stock-error");
const referenceDateFilter = document.querySelector("#reference-date-filter");
const clientFilter = document.querySelector("#client-filter");
const productFilter = document.querySelector("#product-filter");
const clearFiltersButton = document.querySelector("#clear-filters");
const distributionSummary = document.querySelector("#distribution-summary");
const donutSegments = document.querySelector("#donut-segments");
const donutTotal = document.querySelector("#donut-total");
const donutDescription = document.querySelector("#donut-description");
const donutLegend = document.querySelector("#donut-legend");
const scheduleList = document.querySelector("#schedule-list");
const scheduleError = document.querySelector("#schedule-error");
const svgNamespace = "http://www.w3.org/2000/svg";
const donutRadius = 78;
const donutCircumference = 2 * Math.PI * donutRadius;
const quantityFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
let allRecords = [];
let requestSequence = 0;
let scheduleRequestSequence = 0;

function formatDate(date) {
  return date ? date.split("-").reverse().join("/") : "---";
}

function formatTonnes(kilograms) {
  return tonnesFormat.format(Number(kilograms) / 1000);
}

function displayProduct(product) {
  const normalized = String(product || "").trim().toLocaleUpperCase("pt-BR");
  return productNames.get(normalized) || product;
}

function compareOrderNumbers(first, second) {
  const parse = (value) => {
    const match = /^(\d{4})\/(\d{4})$/.exec(String(value || ""));
    return match ? [Number(match[2]), Number(match[1])] : null;
  };
  const firstParts = parse(first);
  const secondParts = parse(second);
  if (!firstParts || !secondParts) {
    return String(first || "").localeCompare(String(second || ""), "pt-BR");
  }
  return firstParts[0] - secondParts[0] || firstParts[1] - secondParts[1];
}

function scheduleTimestamp(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(value || ""));
  return match ? `${match[3]}/${match[2]} ${match[4]}:${match[5]}` : "--/-- --:--";
}

function scheduleGroups(records) {
  const groups = new Map();
  for (const record of records) {
    const key = JSON.stringify([record.navio, record.berco, record.produto, record.status]);
    let group = groups.get(key);
    if (!group) {
      group = {
        navio: record.navio,
        berco: record.berco,
        produto: record.produto,
        status: record.status,
        exporters: new Map(),
        dataInicio: null,
        dataTermino: null,
        primeiraOrdem: record.numero,
      };
      groups.set(key, group);
    }

    const aliasId = String(record.apelido_id);
    let exporter = group.exporters.get(aliasId);
    if (!exporter) {
      exporter = {
        name: record.exportador || `Exportador ${aliasId}`,
        apelidoId: aliasId,
        qtde: 0,
        pesoFita: 0,
      };
      group.exporters.set(aliasId, exporter);
    }
    const quantity = Number(record.qtde);
    const weight = Number(record.peso_fita);
    if (!Number.isSafeInteger(quantity) || quantity < 0 || !Number.isSafeInteger(weight) || weight < 0) {
      throw new Error("A programação contém uma quantidade inválida.");
    }
    exporter.qtde += quantity;
    exporter.pesoFita = Math.max(exporter.pesoFita, weight);

    if (record.data_inicio && (!group.dataInicio || record.data_inicio < group.dataInicio)) {
      group.dataInicio = record.data_inicio;
    }
    if (record.data_termino && (!group.dataTermino || record.data_termino > group.dataTermino)) {
      group.dataTermino = record.data_termino;
    }
    if (compareOrderNumbers(record.numero, group.primeiraOrdem) < 0) {
      group.primeiraOrdem = record.numero;
    }
  }
  return [...groups.values()];
}

function appendScheduleText(parent, tagName, className, text) {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  parent.append(element);
}

function renderSchedule(data) {
  const groups = scheduleGroups(data.registros);
  const finished = groups
    .filter((group) => group.status === "FINALIZADO")
    .sort((first, second) =>
      String(second.dataTermino || "").localeCompare(String(first.dataTermino || ""))
      || compareOrderNumbers(second.primeiraOrdem, first.primeiraOrdem),
    );
  const inProgress = groups
    .filter((group) => group.status === "EM ATENDIMENTO")
    .sort((first, second) =>
      String(second.dataInicio || "").localeCompare(String(first.dataInicio || ""))
      || first.navio.localeCompare(second.navio, "pt-BR"),
    );
  const waiting = groups
    .filter((group) => group.status === "AGUARDANDO")
    .sort((first, second) =>
      compareOrderNumbers(first.primeiraOrdem, second.primeiraOrdem)
      || first.navio.localeCompare(second.navio, "pt-BR"),
    );
  const visibleGroups = [...finished.slice(0, 1), ...inProgress, ...waiting];
  if (visibleGroups.length === 0) {
    const empty = document.createElement("p");
    empty.className = "schedule-message";
    empty.textContent = "Não há ordens de embarque para exibir.";
    scheduleList.replaceChildren(empty);
    return;
  }

  const cards = visibleGroups.map((group) => {
    const card = document.createElement("article");
    card.className = `schedule-card schedule-${group.status === "FINALIZADO"
      ? "finished"
      : group.status === "EM ATENDIMENTO" ? "in-progress" : "waiting"}`;
    appendScheduleText(
      card,
      "h3",
      "schedule-status",
      group.status === "EM ATENDIMENTO" ? "EM ANDAMENTO" : group.status,
    );
    appendScheduleText(
      card,
      "p",
      "schedule-vessel",
      group.status === "AGUARDANDO"
        ? `MV: ${group.navio} - ${displayProduct(group.produto)}`
        : `MV: ${group.navio} - ${group.berco || "—"} - ${displayProduct(group.produto)}`,
    );

    if (group.status === "AGUARDANDO") {
      for (const exporter of group.exporters.values()) {
        appendScheduleText(
          card,
          "p",
          "schedule-exporter",
          `(${exporter.name} - ${exporter.apelidoId}) - `
            + `(${quantityFormat.format(exporter.qtde)})`,
        );
      }
    } else {
      appendScheduleText(
        card,
        "p",
        "schedule-timing",
        `(${scheduleTimestamp(group.dataInicio)}) - `
          + `(${scheduleTimestamp(group.dataTermino)})`,
      );
      const programmed = [...group.exporters.values()]
        .reduce((sum, exporter) => sum + exporter.qtde, 0);
      const shipped = [...group.exporters.values()]
        .reduce((sum, exporter) => sum + exporter.pesoFita, 0);
      appendScheduleText(
        card,
        "p",
        "schedule-metrics",
        `PROGR.: ${quantityFormat.format(programmed)} - `
          + `${group.status === "FINALIZADO" ? "REALIZ:" : "REALIZ.:"} `
          + quantityFormat.format(shipped),
      );
    }
    return card;
  });
  scheduleList.replaceChildren(...cards);
}

async function loadSchedule() {
  const requestId = ++scheduleRequestSequence;
  scheduleError.hidden = true;
  try {
    const response = await fetch("/api/ordem-embarque", { cache: "no-store" });
    const data = await response.json();
    if (requestId !== scheduleRequestSequence) {
      return;
    }
    if (!response.ok) {
      throw new Error(data.erro || "Não foi possível carregar a programação de embarque.");
    }
    if (!data || !Array.isArray(data.registros)) {
      throw new Error("A resposta da programação de embarque está inválida.");
    }
    renderSchedule(data);
  } catch (error) {
    if (requestId !== scheduleRequestSequence) {
      return;
    }
    scheduleError.textContent = error.message;
    scheduleError.hidden = false;
    const message = document.createElement("p");
    message.className = "schedule-message";
    message.textContent = "Falha ao carregar a programação.";
    scheduleList.replaceChildren(message);
  }
}

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pt-BR");
}

function addCell(row, value, className = "") {
  const cell = document.createElement("td");
  cell.textContent = value;
  if (className) {
    cell.className = className;
  }
  row.append(cell);
}

function renderEmptyState(message) {
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = 5;
  cell.className = "empty-state";
  cell.textContent = message;
  row.append(cell);
  rowsElement.replaceChildren(row);
}

function renderClientDistribution(records) {
  const clientsById = new Map();
  for (const record of records) {
    const key = String(record.apelido_id ?? record.cliente);
    const available = Number(record.disponivel);
    const client = clientsById.get(key) || {
      name: record.cliente || `Cliente ${record.apelido_id}`,
      available: 0,
    };
    if (Number.isFinite(available)) {
      client.available += available;
    }
    clientsById.set(key, client);
  }

  const clients = [...clientsById.values()].sort((first, second) =>
    second.available - first.available
    || first.name.localeCompare(second.name, "pt-BR"),
  );
  const positiveClients = clients.filter((client) => client.available > 0);
  const positiveTotal = positiveClients.reduce((sum, client) => sum + client.available, 0);
  let offset = 0;
  donutSegments.replaceChildren();

  positiveClients.forEach((client, index) => {
    const segmentLength = (client.available / positiveTotal) * donutCircumference;
    const segment = document.createElementNS(svgNamespace, "circle");
    segment.setAttribute("class", "donut-segment");
    segment.setAttribute("cx", "120");
    segment.setAttribute("cy", "120");
    segment.setAttribute("r", String(donutRadius));
    segment.setAttribute(
      "stroke",
      `hsl(${Math.round(index * 137.508) % 360} 62% 48%)`,
    );
    segment.setAttribute(
      "stroke-dasharray",
      `${segmentLength} ${donutCircumference - segmentLength}`,
    );
    segment.setAttribute("stroke-dashoffset", String(-offset));
    donutSegments.append(segment);
    offset += segmentLength;
  });

  donutTotal.textContent = formatTonnes(positiveTotal);
  donutTotal.setAttribute("font-size", positiveTotal > 999999999 ? "12" : "19");
  donutDescription.textContent = positiveClients.length
    ? `Disponível positivo de ${positiveClients.length} cliente(s), totalizando `
      + `${formatTonnes(positiveTotal)} toneladas.`
    : "Não há disponível positivo para compor a rosca.";
  distributionSummary.textContent = positiveClients.length
    ? `${positiveClients.length} cliente(s) com disponível positivo`
      + ` · ${formatTonnes(positiveTotal)} t no total`
    : "Nenhum saldo positivo para compor a rosca.";

  if (clients.length === 0) {
    const empty = document.createElement("li");
    empty.className = "donut-empty";
    empty.textContent = "Nenhum cliente corresponde aos filtros.";
    donutLegend.replaceChildren(empty);
    return;
  }

  const positiveColors = new Map(positiveClients.map((client, index) => [
    client,
    `hsl(${Math.round(index * 137.508) % 360} 62% 48%)`,
  ]));
  const legendItems = clients.map((client) => {
    const entry = document.createElement("li");
    entry.className = "donut-legend-entry";
    const clientName = document.createElement("span");
    clientName.className = "donut-legend-client";
    const swatch = document.createElement("span");
    swatch.className = "donut-swatch";
    swatch.style.backgroundColor = positiveColors.get(client) || "#aab8c2";
    swatch.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "donut-legend-name";
    name.textContent = client.name;
    clientName.append(swatch, name);
    const value = document.createElement("span");
    value.className = "donut-legend-value";
    value.textContent = `${formatTonnes(client.available)} t`;
    entry.append(clientName, value);
    return entry;
  });
  donutLegend.replaceChildren(...legendItems);
}

function renderFilteredStocks() {
  const search = normalizeSearchText(clientFilter.value.trim());
  const selectedProduct = productFilter.value;
  const records = allRecords.filter((record) => {
    if (search && !normalizeSearchText(record.cliente).includes(search)) {
      return false;
    }
    return !selectedProduct
      || String(record.produto).trim().toLocaleUpperCase("pt-BR") === selectedProduct;
  });

  if (allRecords.length === 0) {
    summaryElement.textContent = "Nenhum saldo ativo para exibir.";
    renderEmptyState("Não há saldos de clientes disponíveis.");
    renderClientDistribution([]);
    return;
  }

  if (records.length === 0) {
    summaryElement.textContent = "Nenhum saldo corresponde aos filtros.";
    renderEmptyState("Ajuste os filtros para exibir os saldos.");
    renderClientDistribution([]);
    return;
  }

  const clients = new Set(records.map((record) => record.apelido_id));
  summaryElement.textContent =
    `${clients.size} cliente(s) · ${records.length} saldo(s) em toneladas`
    + (records.length === allRecords.length ? "" : ` · ${allRecords.length} no total`);

  const rows = records.map((record) => {
    const row = document.createElement("tr");
    addCell(row, record.cliente);
    addCell(row, displayProduct(record.produto));
    addCell(row, formatTonnes(record.estoque));
    addCell(row, formatTonnes(record.retencao));
    addCell(row, formatTonnes(record.disponivel));
    return row;
  });
  rowsElement.replaceChildren(...rows);
  renderClientDistribution(records);
}

function renderStocks(data, selectedDate) {
  referenceDateElement.textContent = formatDate(data.dataReferencia);
  referenceDateFilter.max = data.ultimaDataDisponivel || data.dataReferencia || "";
  referenceDateFilter.value = selectedDate || data.dataReferencia || "";
  allRecords = data.registros;
  renderFilteredStocks();
}

async function loadStocks(selectedDate = "") {
  const requestId = ++requestSequence;
  errorElement.hidden = true;
  try {
    const url = selectedDate
      ? `/api/estoque-clientes?data=${encodeURIComponent(selectedDate)}`
      : "/api/estoque-clientes";
    const response = await fetch(url, { cache: "no-store" });
    const data = await response.json();
    if (requestId !== requestSequence) {
      return;
    }
    if (!response.ok) {
      throw new Error(data.erro || "Não foi possível carregar o estoque por clientes.");
    }
    if (!data || !Array.isArray(data.registros)) {
      throw new Error("A resposta do estoque por clientes está inválida.");
    }
    renderStocks(data, selectedDate);
  } catch (error) {
    if (requestId !== requestSequence) {
      return;
    }
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    summaryElement.textContent = "Os dados não puderam ser carregados.";
    renderEmptyState("Falha ao carregar os saldos.");
    renderClientDistribution([]);
  }
}

referenceDateFilter.addEventListener("change", () => {
  void loadStocks(referenceDateFilter.value);
});
clientFilter.addEventListener("input", renderFilteredStocks);
productFilter.addEventListener("change", renderFilteredStocks);
clearFiltersButton.addEventListener("click", () => {
  referenceDateFilter.value = "";
  clientFilter.value = "";
  productFilter.value = "";
  void loadStocks();
});

void loadStocks();
void loadSchedule();
setInterval(() => void loadSchedule(), 60 * 1000);
