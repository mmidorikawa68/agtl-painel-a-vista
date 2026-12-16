const monthNames = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
];
const shiftTransitionDate = "2026-12-16";
const legacyShifts = [
  { code: "A", label: "Turno A", className: "shift-a" },
  { code: "B", label: "Turno B", className: "shift-b" },
  { code: "C", label: "Turno C", className: "shift-c" },
  { code: "F", label: "Turno F", className: "shift-f" },
];
const fiveByTwoShifts = [
  { code: "A-D", label: "A - Diurno", currentLabel: "Turno A - Diurno", className: "shift-a-d" },
  { code: "A-N", label: "A - Noturno", currentLabel: "Turno A - Noturno", className: "shift-a-n" },
  { code: "B-D", label: "B - Diurno", currentLabel: "Turno B - Diurno", className: "shift-b-d" },
  { code: "B-N", label: "B - Noturno", currentLabel: "Turno B - Noturno", className: "shift-b-n" },
];
const numberFormat = new Intl.NumberFormat("pt-BR");
const weightFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const yearInput = document.querySelector("#year");
const monthInput = document.querySelector("#month");
const form = document.querySelector("#period-filter");
const errorElement = document.querySelector("#load-error");
const firebaseDatabaseUrl = "https://agtl-painel-a-vista-default-rtdb.firebaseio.com";

function formatQuantity(value) {
  return value > 0 ? numberFormat.format(value) : "---";
}

function formatWeight(value) {
  return value === null || value === undefined ? "---" : weightFormat.format(value);
}

function formatMonth(year, month) {
  if (month === 0) {
    return `Todos ${year}`;
  }
  const name = monthNames[month - 1];
  return `${name.charAt(0).toLocaleUpperCase("pt-BR")}${name.slice(1)} ${year}`;
}

function summarizeDays(days) {
  const totals = {
    turnos: Object.fromEntries(
      [...legacyShifts, ...fiveByTwoShifts].map(({ code }) => [code, 0]),
    ),
    quantidade: 0,
    pesoKg: null,
    produtos: {},
  };

  for (const day of days) {
    for (const shift of Object.keys(totals.turnos)) {
      totals.turnos[shift] += day.turnos[shift] ?? 0;
    }
    totals.quantidade += day.quantidade;
    if (day.pesoKg != null) {
      totals.pesoKg = (totals.pesoKg ?? 0) + day.pesoKg;
    }
    for (const [product, metric] of Object.entries(day.produtos ?? {})) {
      if (!totals.produtos[product]) {
        totals.produtos[product] = { quantidade: 0, pesoKg: null };
      }
      totals.produtos[product].quantidade += metric.quantidade;
      if (metric.pesoKg != null) {
        totals.produtos[product].pesoKg =
          (totals.produtos[product].pesoKg ?? 0) + metric.pesoKg;
      }
    }
  }
  return totals;
}

function selectPeriod(annualData, year, month) {
  if (
    !annualData ||
    annualData.ano !== year ||
    !Array.isArray(annualData.dias) ||
    !annualData.turnoAtual
  ) {
    throw new Error(`O JSON de descargas para ${year} está inválido.`);
  }
  const monthPrefix = month === 0 ? null : `${year}-${String(month).padStart(2, "0")}-`;
  const days = monthPrefix
    ? annualData.dias.filter((day) => day.data.startsWith(monthPrefix))
    : annualData.dias;
  return {
    atualizadoEm: annualData.atualizadoEm,
    ano: year,
    mes: month,
    turnoAtual: annualData.turnoAtual,
    dias: days,
    totais: summarizeDays(days),
  };
}

function keepCurrentDateVisible() {
  const tableContainer = document.querySelector(".table-container");
  const currentDate = new Date();
  const selectedYear = Number(yearInput.value);
  const selectedMonth = Number(monthInput.value);

  if (
    selectedYear !== currentDate.getFullYear()
    || (selectedMonth !== 0 && selectedMonth !== currentDate.getMonth() + 1)
  ) {
    tableContainer.scrollTop = 0;
    return;
  }

  const currentDay = currentDate.getDate();
  const firstVisibleDay = currentDay <= 10 ? 1 : currentDay <= 20 ? 8 : 18;
  const visibleMonth = selectedMonth === 0 ? currentDate.getMonth() + 1 : selectedMonth;
  const targetDate = `${selectedYear}-${String(visibleMonth).padStart(2, "0")}-${String(firstVisibleDay).padStart(2, "0")}`;
  const row = document.querySelector(`#daily-rows tr[data-date="${targetDate}"]`);
  const tableHeader = tableContainer.querySelector("thead");

  if (!row || !tableHeader) {
    return;
  }

  tableContainer.scrollTop =
    tableContainer.scrollTop
    + row.getBoundingClientRect().top
    - tableContainer.getBoundingClientRect().top
    - tableContainer.clientTop
    - tableHeader.getBoundingClientRect().height;
}

function appendCell(row, value, header = false) {
  const cell = document.createElement(header ? "th" : "td");
  if (header) {
    cell.scope = "row";
  }
  cell.textContent = value;
  row.append(cell);
}

function getVisibleShifts(days) {
  const includesLegacySchedule = days.some((day) => day.data < shiftTransitionDate);
  const includesFiveByTwoSchedule = days.some((day) => day.data >= shiftTransitionDate);
  return [
    ...(includesLegacySchedule ? legacyShifts : []),
    ...(includesFiveByTwoSchedule ? fiveByTwoShifts : []),
  ];
}

function renderShiftHeadings(shifts) {
  const headings = document.querySelector("#shift-headings");
  const shiftRow = document.createElement("tr");
  const quantityRow = document.createElement("tr");
  const dateHeader = document.createElement("th");
  dateHeader.scope = "col";
  dateHeader.rowSpan = 2;
  dateHeader.textContent = "Data";
  shiftRow.append(dateHeader);

  for (const shift of shifts) {
    const header = document.createElement("th");
    header.scope = "col";
    header.className = shift.className;
    header.textContent = shift.label;
    shiftRow.append(header);

    const quantityHeader = document.createElement("th");
    quantityHeader.scope = "col";
    quantityHeader.className = shift.className;
    quantityHeader.textContent = "Qtde";
    quantityRow.append(quantityHeader);
  }

  const dailyTotalHeader = document.createElement("th");
  dailyTotalHeader.scope = "col";
  dailyTotalHeader.colSpan = 2;
  dailyTotalHeader.className = "daily-total";
  dailyTotalHeader.textContent = "Total do Dia";
  shiftRow.append(dailyTotalHeader);
  for (const label of ["Qtde", "Peso KG"]) {
    const header = document.createElement("th");
    header.scope = "col";
    header.className = "daily-total";
    header.textContent = label;
    quantityRow.append(header);
  }
  headings.replaceChildren(shiftRow, quantityRow);
}

function render(data) {
  document.querySelector("#updated-at").textContent = new Date(data.atualizadoEm)
    .toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  document.querySelector("#mobile-month-label").textContent = formatMonth(data.ano, data.mes);
  const periodLabel = data.mes === 0 ? "Ano" : "Mês";
  const totalLabel = data.mes === 0 ? "Totais do Ano" : "Totais do Mês";
  document.querySelector("#mobile-period-heading").textContent = totalLabel;
  document.querySelector("#mobile-shift-heading").textContent =
    `Veículos por Turno no ${periodLabel}`;
  document.querySelector("#mobile-shift-totals").setAttribute(
    "aria-label",
    `Veículos por turno no ${periodLabel.toLocaleLowerCase("pt-BR")}`,
  );
  document.querySelector("#mobile-product-heading").textContent = totalLabel;
  const current = data.turnoAtual;
  const currentFiveByTwoShift = fiveByTwoShifts.find(({ code }) => code === current.turno);
  document.querySelector("#current-shift").textContent = current.turno === "F"
    ? `F (horário do Turno ${current.turnoBase})`
    : currentFiveByTwoShift?.currentLabel ?? current.turno;
  document.querySelector("#current-soja").textContent = formatQuantity(current.produtos.Soja);
  document.querySelector("#current-milho").textContent = formatQuantity(current.produtos.Milho);
  document.querySelector("#current-weight").textContent = formatWeight(current.pesoKg);

  const visibleShifts = getVisibleShifts(data.dias);
  renderShiftHeadings(visibleShifts);
  const mobileShiftGrid = document.querySelector("#mobile-shift-grid");
  mobileShiftGrid.replaceChildren();
  for (const shift of visibleShifts) {
    const item = document.createElement("div");
    item.className = `mobile-shift-item ${shift.className}`;
    const label = document.createElement("span");
    label.textContent = shift.label;
    const value = document.createElement("strong");
    value.id = `month-shift-${shift.code.toLowerCase()}`;
    value.textContent = "---";
    item.append(label, value);
    mobileShiftGrid.append(item);
  }

  const dailyRows = document.querySelector("#daily-rows");
  dailyRows.replaceChildren();
  for (const day of data.dias) {
    const row = document.createElement("tr");
    const [year, month, date] = day.data.split("-");
    row.dataset.date = day.data;
    appendCell(row, `${date}/${month}/${year}`);
    for (const shift of visibleShifts) {
      appendCell(row, formatQuantity(day.turnos[shift.code] ?? 0));
    }
    appendCell(row, formatQuantity(day.quantidade));
    appendCell(row, formatWeight(day.pesoKg));
    dailyRows.append(row);
  }

  const totalRow = document.createElement("tr");
  appendCell(totalRow, `TOTAL DO ${data.mes === 0 ? "ANO" : "MÊS"}`, true);
  for (const shift of visibleShifts) {
    appendCell(totalRow, formatQuantity(data.totais.turnos[shift.code] ?? 0));
    document.querySelector(`#month-shift-${shift.code.toLowerCase()}`).textContent =
      formatQuantity(data.totais.turnos[shift.code] ?? 0);
  }
  appendCell(totalRow, formatQuantity(data.totais.quantidade));
  appendCell(totalRow, formatWeight(data.totais.pesoKg));
  document.querySelector("#monthly-totals").replaceChildren(totalRow);

  const productTotals = document.querySelector("#product-totals");
  productTotals.replaceChildren();
  const products = Object.entries(data.totais.produtos);
  if (products.length === 0) {
    const empty = document.createElement("span");
    empty.className = "product-total";
    empty.textContent = "---";
    productTotals.append(empty);
  } else {
    for (const [name, values] of products) {
      const item = document.createElement("span");
      item.className = "product-total";
      item.append(document.createTextNode(`${name}: `));
      const summary = document.createElement("strong");
      summary.textContent =
        `${numberFormat.format(values.quantidade)} veículos · ${formatWeight(values.pesoKg)} kg`;
      item.append(summary);
      productTotals.append(item);
    }
  }
  document.querySelector("#month-soja").textContent =
    formatQuantity(data.totais.produtos.Soja?.quantidade || 0);
  document.querySelector("#month-milho").textContent =
    formatQuantity(data.totais.produtos.Milho?.quantidade || 0);
  document.querySelector("#month-quantity").textContent = formatQuantity(data.totais.quantidade);

  keepCurrentDateVisible();
}

async function loadData() {
  errorElement.hidden = true;
  const year = Number(yearInput.value);
  const month = Number(monthInput.value);
  const url =
    `${firebaseDatabaseUrl}/dashboards/descarga_por_turno_${year}.json`;
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(
        `Não foi possível consultar os dados de descargas no Firebase (HTTP ${response.status}).`,
      );
    }
    const annualData = await response.json();
    if (annualData === null) {
      throw new Error(
        `Não há JSON de descargas publicado em /dashboards/descarga_por_turno_${year}. Confira o upload do importador.`,
      );
    }
    render(selectPeriod(annualData, year, month));
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
  }
}

const now = new Date();
const saoPauloDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "numeric",
}).formatToParts(now);
yearInput.value = saoPauloDate.find(({ type }) => type === "year").value;
monthInput.value = saoPauloDate.find(({ type }) => type === "month").value;
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void loadData();
});
window.setInterval(() => void loadData(), 15 * 60 * 1000);
void loadData();
