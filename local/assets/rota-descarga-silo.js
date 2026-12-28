const form = document.querySelector("#route-form");
const startAt = document.querySelector("#start-at");
const product = document.querySelector("#product");
const destination = document.querySelector("#destination");
const statusMessage = document.querySelector("#silo-status");
const message = document.querySelector("#message");
const submitButton = document.querySelector("#submit-button");
const deleteButton = document.querySelector("#delete-button");
const cancelEditButton = document.querySelector("#cancel-edit-button");
const refreshRoutesButton = document.querySelector("#refresh-routes-button");
const routeListStatus = document.querySelector("#route-list-status");
const routeList = document.querySelector("#route-list");
const serverWarning = document.querySelector("#server-warning");
const operationMode = document.querySelector("#operation-mode");
const routePanel = document.querySelector("#route-panel");
const percentagePanel = document.querySelector("#percentage-panel");
const percentageForm = document.querySelector("#percentage-form");
const embarkAt = document.querySelector("#embark-at");
const percentageSilos = document.querySelector("#percentage-silos");
const percentageFields = document.querySelector("#percentage-fields");
const percentageTotal = document.querySelector("#percentage-total");
const percentageMessage = document.querySelector("#percentage-message");
const savePercentagesButton = document.querySelector("#save-percentages-button");
const cancelPercentageEditButton = document.querySelector("#cancel-percentage-edit-button");
const percentageHistoryStatus = document.querySelector("#percentage-history-status");
const percentageHistoryList = document.querySelector("#percentage-history-list");
let lookupSequence = 0;
let percentageHistorySequence = 0;
let eligibleSilos = [];
let routes = [];
let selectedRoute = null;
let percentageRecords = [];
let selectedPercentageRecord = null;

function currentLocalDateTime() {
  const now = new Date();
  const localTime = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return localTime.toISOString().slice(0, 16);
}

function showMessage(text, kind) {
  message.textContent = text;
  message.className = `message ${kind}`;
  message.hidden = false;
}

function showPercentageMessage(text, kind) {
  percentageMessage.textContent = text;
  percentageMessage.className = `message ${kind}`;
  percentageMessage.hidden = false;
}

function updateOperationMode() {
  const percentagesSelected = operationMode.value === "percentages";
  routePanel.hidden = percentagesSelected;
  percentagePanel.hidden = !percentagesSelected;
}

function percentageUnits(value) {
  const match = /^(\d{1,3})(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) {
    return null;
  }
  const units = Number(match[1]) * 10000000 + Number((match[2] || "").padEnd(7, "0"));
  return units <= 1000000000 ? units : null;
}

function formatPercentage(units) {
  return (units / 10000000).toLocaleString("pt-BR", {
    minimumFractionDigits: 7,
    maximumFractionDigits: 7,
  });
}

function updatePercentageTotal() {
  const inputs = Array.from(percentageFields.querySelectorAll("input"));
  const values = inputs.map((input) => percentageUnits(input.value));
  const total = values.reduce((sum, value) => sum + (value === null ? 0 : value), 0);
  const complete = inputs.length > 0 && values.every((value) => value !== null);
  const validTotal = complete && total === 1000000000;
  percentageTotal.textContent = !inputs.length
    ? "Selecione os silos e informe os percentuais."
    : validTotal
      ? "Soma informada: 100,0000000%."
      : `A soma deve totalizar 100,0000000%. Soma informada: ${formatPercentage(total)}%.`;
  savePercentagesButton.textContent = selectedPercentageRecord
    ? "Alterar percentuais"
    : "Salvar percentuais";
  savePercentagesButton.disabled = !validTotal;
  cancelPercentageEditButton.hidden = selectedPercentageRecord === null;
}

function renderPercentageFields(initialPercentages = null) {
  const silos = percentageSilos.value ? percentageSilos.value.split("/") : [];
  percentageFields.replaceChildren();
  percentageFields.hidden = silos.length === 0;

  for (const [index, silo] of silos.entries()) {
    const field = document.createElement("div");
    field.className = "percentage-field";
    const inputId = `percentage-${silo}`;
    const label = document.createElement("label");
    label.htmlFor = inputId;
    label.textContent = `Percentual do silo ${silo}`;
    const input = document.createElement("input");
    input.id = inputId;
    input.name = "percentual";
    input.type = "number";
    input.min = "0";
    input.max = "100";
    input.step = "0.0000001";
    input.required = true;
    if (Array.isArray(initialPercentages) && initialPercentages[index] !== undefined) {
      input.value = String(initialPercentages[index]);
    } else if (silos.length === 1 && index === 0) {
      input.value = "100.0000000";
    }
    input.addEventListener("input", updatePercentageTotal);
    field.append(label, input);
    percentageFields.append(field);
  }
  updatePercentageTotal();
}

function formatLocalDateTime(value) {
  if (!value || !value.includes("T")) {
    return "Data/hora não informada";
  }
  const [date, time] = value.split("T");
  return `${date.split("-").reverse().join("/")} ${time}`;
}

function formatHistoryPercentages(record) {
  const silos = record.silos.split("/");
  if (!Array.isArray(record.percentual) || record.percentual.length !== silos.length) {
    return "Percentuais não disponíveis.";
  }
  const values = record.percentual.map((value) => {
    const percentage = Number(value);
    return Number.isFinite(percentage) && value !== null
      ? `${percentage.toLocaleString("pt-BR", {
        minimumFractionDigits: 7,
        maximumFractionDigits: 7,
      })}%`
      : null;
  });
  if (values.some((value) => value === null)) {
    return "Percentuais não disponíveis.";
  }
  return silos.map((silo, index) => `${silo}: ${values[index]}`).join(" · ");
}

function renderPercentageHistory(records) {
  percentageRecords = records;
  percentageHistoryList.replaceChildren();
  for (const record of records) {
    const item = document.createElement("article");
    item.className = "percentage-history-item";
    const heading = document.createElement("strong");
    heading.textContent = `#${record.id_perc} · ${formatLocalDateTime(record.dataembarque)}`;
    const headingRow = document.createElement("div");
    headingRow.className = "percentage-history-item-heading";
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.className = "button-secondary percentage-history-edit";
    editButton.dataset.percentageId = String(record.id_perc);
    editButton.textContent = "Editar";
    headingRow.append(heading, editButton);
    const details = document.createElement("p");
    details.textContent = formatHistoryPercentages(record);
    item.append(headingRow, details);
    percentageHistoryList.append(item);
  }
}

async function loadPercentageHistory() {
  const sequence = ++percentageHistorySequence;
  const silos = percentageSilos.value;
  percentageRecords = [];
  percentageHistoryList.replaceChildren();
  if (!silos) {
    percentageHistoryStatus.textContent = "Selecione uma combinação de silos para consultar o histórico.";
    return;
  }

  percentageHistoryStatus.textContent = `Carregando registros para os silos ${silos}...`;
  try {
    const query = new URLSearchParams({ silos });
    const response = await fetch(`/api/perc-embarques?${query}`);
    const result = await response.json();
    if (sequence !== percentageHistorySequence) {
      return;
    }
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível carregar o histórico de percentuais.");
    }
    renderPercentageHistory(result.registros);
    percentageHistoryStatus.textContent = result.registros.length
      ? `${result.registros.length} registro(s) para a combinação ${silos}.`
      : `Nenhum registro anterior para a combinação ${silos}.`;
  } catch (error) {
    if (sequence === percentageHistorySequence) {
      percentageHistoryStatus.textContent = error.message;
    }
  }
}

function editPercentageRecord(id) {
  const record = percentageRecords.find((entry) => String(entry.id_perc) === String(id));
  if (!record || !record.dataembarque) {
    showPercentageMessage("O registro selecionado não tem uma data válida para edição.", "error");
    return;
  }
  selectedPercentageRecord = record;
  embarkAt.value = record.dataembarque;
  percentageSilos.value = record.silos;
  renderPercentageFields(record.percentual);
  percentageMessage.hidden = true;
  percentageForm.scrollIntoView({ behavior: "smooth", block: "start" });
}

function cancelPercentageEdit() {
  selectedPercentageRecord = null;
  percentageForm.reset();
  embarkAt.value = currentLocalDateTime();
  percentageSilos.value = "";
  renderPercentageFields();
  percentageMessage.hidden = true;
}

function hasPendingChanges() {
  return selectedRoute && (
    startAt.value !== selectedRoute.data_hora_inicio
    || product.value !== selectedRoute.produto
    || destination.value !== selectedRoute.silo_destino
  );
}

function updateActionButtons() {
  const assignmentIsEligible = eligibleSilos.includes(destination.value);
  submitButton.textContent = selectedRoute ? "Alterar descarga" : "Salvar rota";
  submitButton.disabled = destination.disabled
    || !assignmentIsEligible
    || (selectedRoute !== null && !hasPendingChanges());
  deleteButton.hidden = selectedRoute === null;
  deleteButton.disabled = selectedRoute === null;
  cancelEditButton.hidden = selectedRoute === null;
}

function describeSilo(state, selectedProduct) {
  if (state.situacao === "desconhecido") {
    return "situação desconhecida";
  }
  if (state.situacao === "vazio") {
    return `vazio após ${state.esvaziadoPor}`;
  }
  if (state.produto === selectedProduct) {
    return `ocupado com ${state.produto} · compatível`;
  }
  return `ocupado com ${state.produto}`;
}

function renderSilos(silos, selectedProduct) {
  const preferredSilo = destination.value || selectedRoute?.silo_destino || "";
  eligibleSilos = [];
  destination.replaceChildren(new Option("Selecione o silo", ""));
  for (const state of silos) {
    const sameExistingAssignment = selectedRoute
      && selectedRoute.produto === selectedProduct
      && selectedRoute.silo_destino === state.silo;
    const compatible = state.situacao === "vazio"
      || (state.situacao === "ocupado" && state.produto === selectedProduct)
      || sameExistingAssignment;
    const option = new Option(
      `Silo ${state.silo} — ${describeSilo(state, selectedProduct)}`,
      state.silo,
    );
    option.disabled = !compatible;
    destination.add(option);
    if (compatible) {
      eligibleSilos.push(state.silo);
      if (state.silo === preferredSilo) {
        destination.value = state.silo;
      }
    }
  }
  destination.disabled = !selectedProduct || eligibleSilos.length === 0;
  if (!selectedProduct) {
    statusMessage.textContent = "Selecione um produto para ver os silos compatíveis.";
  } else if (eligibleSilos.length === 0) {
    statusMessage.textContent = `Nenhum silo está disponível para ${selectedProduct} neste horário.`;
  } else {
    statusMessage.textContent = `Silos compatíveis para ${selectedProduct}: ${eligibleSilos.join(", ")}.`;
  }
  updateActionButtons();
}

async function refreshSilos() {
  const sequence = ++lookupSequence;
  destination.disabled = true;
  updateActionButtons();
  if (!startAt.value) {
    statusMessage.textContent = "Informe a data e hora para consultar os silos.";
    return;
  }

  statusMessage.textContent = "Consultando disponibilidade dos silos...";
  try {
    const query = new URLSearchParams({ data_hora: startAt.value });
    if (selectedRoute) {
      query.set("exclude_id", selectedRoute.idrotamovim);
    }
    const response = await fetch(`/api/silos?${query}`);
    const result = await response.json();
    if (sequence !== lookupSequence) {
      return;
    }
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível consultar os silos.");
    }
    renderSilos(result.silos, product.value);
  } catch (error) {
    if (sequence === lookupSequence) {
      destination.replaceChildren(new Option("Disponibilidade indisponível", ""));
      destination.disabled = true;
      eligibleSilos = [];
      updateActionButtons();
      statusMessage.textContent = error.message;
    }
  }
}

function renderRoutes() {
  routeList.replaceChildren();
  for (const route of routes) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "route-item";
    button.dataset.routeId = String(route.idrotamovim);
    button.setAttribute(
      "aria-pressed",
      selectedRoute && String(selectedRoute.idrotamovim) === String(route.idrotamovim)
        ? "true"
        : "false",
    );

    const fields = [
      `#${route.idrotamovim}`,
      formatLocalDateTime(route.data_hora_inicio),
      route.produto || "Produto não informado",
      route.silo_destino ? `Silo ${route.silo_destino}` : "Silo não informado",
    ];
    for (const text of fields) {
      const field = document.createElement("span");
      field.textContent = text;
      button.append(field);
    }
    routeList.append(button);
  }
}

async function loadRoutes() {
  routeListStatus.textContent = "Carregando descargas...";
  try {
    const response = await fetch("/api/rotas");
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível carregar as descargas.");
    }
    routes = result.rotas;
    renderRoutes();
    routeListStatus.textContent = routes.length
      ? `${routes.length} descarga(s).`
      : "Nenhuma descarga cadastrada.";
  } catch (error) {
    routeListStatus.textContent = error.message;
  }
}

function selectRoute(id) {
  const route = routes.find((entry) => String(entry.idrotamovim) === String(id));
  if (!route || !route.data_hora_inicio) {
    showMessage("A descarga selecionada não tem uma data/hora válida para edição.", "error");
    return;
  }
  selectedRoute = route;
  startAt.value = route.data_hora_inicio;
  product.value = route.produto;
  destination.value = route.silo_destino || "";
  renderRoutes();
  updateActionButtons();
  void refreshSilos();
}

function resetEditor() {
  selectedRoute = null;
  startAt.value = currentLocalDateTime();
  product.value = "";
  destination.replaceChildren(new Option("Selecione primeiro um produto", ""));
  destination.disabled = true;
  eligibleSilos = [];
  renderRoutes();
  updateActionButtons();
  void refreshSilos();
}

async function sendRouteChange() {
  if (!selectedRoute) {
    showMessage("Selecione uma descarga para alterar.", "error");
    return;
  }
  const response = await fetch(`/api/rotas/${selectedRoute.idrotamovim}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      data_hora_inicio: startAt.value,
      produto: product.value,
      silo_destino: destination.value,
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.erro || "Não foi possível alterar a descarga.");
  }
  const checkpoints = result.reprocessar
    .map((item) => `silo ${item.silo} desde ${item.reprocessar_desde}`)
    .join("; ");
  showMessage(`Descarga alterada. Reprocessar ${checkpoints}.`, "success");
  selectedRoute = null;
  await loadRoutes();
  resetEditor();
}

async function sendNewRoute() {
  const response = await fetch("/api/rotas", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      data_hora_inicio: startAt.value,
      produto: product.value,
      silo_destino: destination.value,
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.erro || "Não foi possível salvar a descarga.");
  }
  showMessage(
    `Descarga salva (registro ${result.idrotamovim}). Estoque do silo ${result.silo_destino} será reprocessado desde ${result.reprocessar_desde}.`,
    "success",
  );
  await loadRoutes();
  resetEditor();
}

async function deleteSelectedRoute() {
  if (!selectedRoute) {
    return;
  }
  const confirmed = window.confirm(
    `Excluir a descarga #${selectedRoute.idrotamovim}? O estoque do silo será reprocessado.`,
  );
  if (!confirmed) {
    return;
  }

  deleteButton.disabled = true;
  try {
    const response = await fetch(`/api/rotas/${selectedRoute.idrotamovim}`, {
      method: "DELETE",
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível excluir a descarga.");
    }
    showMessage(
      `Descarga #${result.idrotamovim} excluída. O silo ${result.silo_destino} será reprocessado desde ${result.reprocessar_desde}.`,
      "success",
    );
    selectedRoute = null;
    await loadRoutes();
    resetEditor();
  } catch (error) {
    showMessage(error.message, "error");
    deleteButton.disabled = false;
  }
}

startAt.value = currentLocalDateTime();
embarkAt.value = currentLocalDateTime();
operationMode.addEventListener("change", updateOperationMode);
updateOperationMode();
const isHttpServer = location.protocol === "http:";

if (isHttpServer) {
  serverWarning.hidden = true;
  percentageSilos.addEventListener("change", () => {
    renderPercentageFields();
    void loadPercentageHistory();
  });
  percentageHistoryList.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-percentage-id]");
    if (button) {
      editPercentageRecord(button.dataset.percentageId);
    }
  });
  cancelPercentageEditButton.addEventListener("click", cancelPercentageEdit);
  percentageForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!percentageForm.reportValidity()) {
      return;
    }

    savePercentagesButton.disabled = true;
    percentageMessage.hidden = true;
    const editingRecord = selectedPercentageRecord;
    try {
      const response = await fetch(
        editingRecord
          ? `/api/perc-embarques/${editingRecord.id_perc}`
          : "/api/perc-embarques",
        {
          method: editingRecord ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dataembarque: embarkAt.value,
            silos: percentageSilos.value,
            percentual: Array.from(
              percentageFields.querySelectorAll("input"),
              (input) => input.value,
            ),
          }),
        },
      );
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.erro || "Não foi possível salvar os percentuais.");
      }

      showPercentageMessage(
        `${editingRecord ? "Percentuais alterados" : "Percentuais registrados"} (registro ${
          result.id_perc
        }) a partir de ${formatLocalDateTime(result.dataembarque)}. Relatório Embarque será `
        + `reprocessado desde ${result.reprocessar_desde}.`,
        "success",
      );
      const savedSilos = percentageSilos.value;
      selectedPercentageRecord = null;
      percentageForm.reset();
      embarkAt.value = currentLocalDateTime();
      percentageSilos.value = savedSilos;
      renderPercentageFields();
      void loadPercentageHistory();
    } catch (error) {
      showPercentageMessage(error.message, "error");
      updatePercentageTotal();
    }
  });
  startAt.addEventListener("change", refreshSilos);
  product.addEventListener("change", refreshSilos);
  destination.addEventListener("change", updateActionButtons);
  refreshRoutesButton.addEventListener("click", loadRoutes);
  routeList.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-route-id]");
    if (button) {
      selectRoute(button.dataset.routeId);
    }
  });
  cancelEditButton.addEventListener("click", resetEditor);
  deleteButton.addEventListener("click", deleteSelectedRoute);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!eligibleSilos.includes(destination.value)) {
      showMessage("Selecione um silo compatível com o produto.", "error");
      return;
    }

    submitButton.disabled = true;
    message.hidden = true;
    try {
      if (selectedRoute) {
        await sendRouteChange();
      } else {
        await sendNewRoute();
      }
    } catch (error) {
      showMessage(error.message, "error");
      updateActionButtons();
    }
  });

  void refreshSilos();
  void loadRoutes();
} else {
  statusMessage.textContent = "Abra a aplicação pelo endereço local indicado acima; não use o arquivo diretamente.";
}
