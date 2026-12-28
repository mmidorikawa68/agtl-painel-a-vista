const DESCRIPTIONS = [
  "CLEAN UP",
  "TRANSILAGEM",
  "TRANSFERENCIA",
  "SALDO CLIENTE",
  "TRANSFERENCIA DE PROPRIEDADE",
  "QUEBRA",
  "VARREDURA",
];
const DATE_ONLY_DESCRIPTIONS = new Set(["SALDO CLIENTE", "QUEBRA", "VARREDURA"]);
const SILOS = ["A", "B", "C"];
const form = document.querySelector("#supervisor-form");
const description = document.querySelector("#description");
const startDateTime = document.querySelector("#start-datetime");
const startDate = document.querySelector("#start-date");
const endDateTime = document.querySelector("#end-datetime");
const product = document.querySelector("#product");
const origin = document.querySelector("#origin");
const destination = document.querySelector("#destination");
const destinationStatus = document.querySelector("#destination-status");
const quantity = document.querySelector("#quantity");
const quantityHelp = document.querySelector("#quantity-help");
const retention = document.querySelector("#retention");
const alias = document.querySelector("#alias");
const aliasOrigin = document.querySelector("#alias-origin");
const aliasDestination = document.querySelector("#alias-destination");
const submitButton = document.querySelector("#submit-button");
const deleteButton = document.querySelector("#delete-button");
const cancelEditButton = document.querySelector("#cancel-edit-button");
const refreshListButton = document.querySelector("#refresh-list-button");
const listDescription = document.querySelector("#list-description");
const listStatus = document.querySelector("#list-status");
const operationList = document.querySelector("#operation-list");
const message = document.querySelector("#message");
const serverWarning = document.querySelector("#server-warning");
let aliases = [];
let operations = [];
let selectedOperation = null;
let eligibleDestinations = [];
let transferSourceValid = false;
let transferSequence = 0;
let listSequence = 0;

function currentLocalDateTime() {
  const now = new Date();
  const localTime = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return localTime.toISOString().slice(0, 16);
}

function currentLocalDate() {
  return currentLocalDateTime().slice(0, 10).split("-").reverse().join("/");
}

function isDateOnly() {
  return DATE_ONLY_DESCRIPTIONS.has(description.value);
}

function startValue() {
  return isDateOnly() ? startDate.value.trim() : startDateTime.value;
}

function showMessage(text, kind) {
  message.textContent = text;
  message.className = `message ${kind}`;
  message.hidden = false;
}

function setFieldVisibility(fieldName, visible, required = false) {
  const field = document.querySelector(`[data-field="${fieldName}"]`);
  field.hidden = !visible;
  for (const control of field.querySelectorAll("input, select")) {
    control.disabled = !visible;
    control.required = visible && required;
  }
}

function configureFields() {
  const currentDescription = description.value;
  const dateOnly = isDateOnly();
  setFieldVisibility("data_hora_inicio", true, true);
  startDateTime.hidden = dateOnly;
  startDateTime.disabled = dateOnly;
  startDateTime.required = !dateOnly;
  startDate.hidden = !dateOnly;
  startDate.disabled = !dateOnly;
  startDate.required = dateOnly;
  setFieldVisibility("data_hora_termino", currentDescription === "CLEAN UP", true);
  setFieldVisibility("produto", true, true);
  setFieldVisibility(
    "silo_origem",
    ["CLEAN UP", "TRANSILAGEM", "TRANSFERENCIA", "QUEBRA", "VARREDURA"]
      .includes(currentDescription),
    currentDescription !== "TRANSFERENCIA",
  );
  setFieldVisibility(
    "silo_destino",
    ["TRANSILAGEM", "TRANSFERENCIA"].includes(currentDescription),
    currentDescription === "TRANSILAGEM",
  );
  if (currentDescription === "TRANSFERENCIA") {
    destination.replaceChildren(new Option("Sem silo destino", ""));
    for (const silo of SILOS) {
      destination.add(new Option(silo, silo));
    }
    destination.disabled = false;
    destinationStatus.textContent = "Opcional: informe um destino para somar a quantidade.";
  }
  setFieldVisibility(
    "qtde",
    [
      "TRANSILAGEM",
      "TRANSFERENCIA",
      "SALDO CLIENTE",
      "TRANSFERENCIA DE PROPRIEDADE",
      "QUEBRA",
      "VARREDURA",
    ].includes(currentDescription),
    currentDescription !== "TRANSILAGEM",
  );
  setFieldVisibility("retencao_tecnica", currentDescription === "SALDO CLIENTE", true);
  setFieldVisibility("apelido_id", currentDescription === "SALDO CLIENTE", true);
  setFieldVisibility(
    "apelido_id_origem",
    currentDescription === "TRANSFERENCIA DE PROPRIEDADE",
    true,
  );
  setFieldVisibility(
    "apelido_id_destino",
    currentDescription === "TRANSFERENCIA DE PROPRIEDADE",
    true,
  );

  if (currentDescription === "TRANSILAGEM") {
    quantity.min = "1";
    quantityHelp.textContent = "Em branco: transfere todo o saldo da origem.";
  } else if (currentDescription === "SALDO CLIENTE") {
    quantity.min = "0";
    quantityHelp.textContent = "Informe o saldo do cliente; zero é permitido.";
  } else if (currentDescription === "TRANSFERENCIA DE PROPRIEDADE") {
    quantity.min = "1";
    quantityHelp.textContent = "A quantidade será debitada da origem e creditada no destino.";
  } else if (currentDescription === "TRANSFERENCIA") {
    quantity.min = "1";
    quantityHelp.textContent =
      "Origem subtrai e destino soma a quantidade; informe pelo menos um silo.";
  } else if (["QUEBRA", "VARREDURA"].includes(currentDescription)) {
    quantity.min = "1";
    quantityHelp.textContent = "Informe a quantidade retirada do silo.";
  } else {
    quantity.min = "";
    quantityHelp.textContent = "";
  }
  updateActionButtons();
}

function buildPayload() {
  const currentDescription = description.value;
  const payload = {
    descricao: currentDescription,
    data_hora_inicio: startValue(),
    produto: product.value,
  };
  if (
    ["CLEAN UP", "TRANSILAGEM", "TRANSFERENCIA", "QUEBRA", "VARREDURA"]
      .includes(currentDescription)
  ) {
    payload.silo_origem = origin.value;
  }
  if (currentDescription === "CLEAN UP") {
    payload.data_hora_termino = endDateTime.value;
  }
  if (currentDescription === "TRANSILAGEM") {
    payload.silo_destino = destination.value;
    payload.qtde = quantity.value;
  }
  if (currentDescription === "TRANSFERENCIA") {
    payload.silo_destino = destination.value;
    payload.qtde = quantity.value;
  }
  if (currentDescription === "SALDO CLIENTE") {
    payload.qtde = quantity.value;
    payload.retencao_tecnica = retention.value;
    payload.apelido_id = alias.value;
  }
  if (currentDescription === "TRANSFERENCIA DE PROPRIEDADE") {
    payload.qtde = quantity.value;
    payload.apelido_id_origem = aliasOrigin.value;
    payload.apelido_id_destino = aliasDestination.value;
  }
  if (["QUEBRA", "VARREDURA"].includes(currentDescription)) {
    payload.qtde = quantity.value;
  }
  return payload;
}

function originalPayload(operation) {
  const currentDescription = operation.descricao;
  const payload = {
    descricao: currentDescription,
    data_hora_inicio: DATE_ONLY_DESCRIPTIONS.has(currentDescription)
      ? operation.data_hora_inicio_data
      : operation.data_hora_inicio,
    produto: operation.produto || "",
  };
  if (
    ["CLEAN UP", "TRANSILAGEM", "TRANSFERENCIA", "QUEBRA", "VARREDURA"]
      .includes(currentDescription)
  ) {
    payload.silo_origem = operation.silo_origem || "";
  }
  if (currentDescription === "CLEAN UP") {
    payload.data_hora_termino = operation.data_hora_termino || "";
  }
  if (currentDescription === "TRANSILAGEM") {
    payload.silo_destino = operation.silo_destino || "";
    payload.qtde = operation.qtde == null ? "" : String(operation.qtde);
  }
  if (currentDescription === "TRANSFERENCIA") {
    payload.silo_destino = operation.silo_destino || "";
    payload.qtde = operation.qtde == null ? "" : String(operation.qtde);
  }
  if (currentDescription === "SALDO CLIENTE") {
    payload.qtde = operation.qtde == null ? "" : String(operation.qtde);
    payload.retencao_tecnica = operation.retencao_tecnica == null
      ? ""
      : String(operation.retencao_tecnica);
    payload.apelido_id = operation.apelido_id == null ? "" : String(operation.apelido_id);
  }
  if (currentDescription === "TRANSFERENCIA DE PROPRIEDADE") {
    payload.qtde = operation.qtde == null ? "" : String(operation.qtde);
    payload.apelido_id_origem = operation.apelido_id_origem == null
      ? ""
      : String(operation.apelido_id_origem);
    payload.apelido_id_destino = operation.apelido_id_destino == null
      ? ""
      : String(operation.apelido_id_destino);
  }
  if (["QUEBRA", "VARREDURA"].includes(currentDescription)) {
    payload.qtde = operation.qtde == null ? "" : String(operation.qtde);
  }
  return payload;
}

function hasPendingChanges() {
  if (!selectedOperation) {
    return false;
  }
  const current = buildPayload();
  const original = originalPayload(selectedOperation);
  return Object.keys(current).some((key) => String(current[key] ?? "") !== String(original[key] ?? ""));
}

function updateActionButtons() {
  const transferIsValid = description.value !== "TRANSILAGEM"
    || (transferSourceValid && eligibleDestinations.includes(destination.value));
  const siloAdjustmentIsValid = description.value !== "TRANSFERENCIA"
    || ((origin.value || destination.value)
      && (!origin.value || !destination.value || origin.value !== destination.value));
  const clientsAreDifferent = description.value !== "TRANSFERENCIA DE PROPRIEDADE"
    || (aliasOrigin.value && aliasDestination.value && aliasOrigin.value !== aliasDestination.value);
  submitButton.textContent = selectedOperation ? "Alterar operação" : "Salvar operação";
  submitButton.disabled = !form.checkValidity()
    || !transferIsValid
    || !siloAdjustmentIsValid
    || !clientsAreDifferent
    || (selectedOperation !== null && !hasPendingChanges());
  deleteButton.hidden = selectedOperation === null;
  deleteButton.disabled = selectedOperation === null;
  cancelEditButton.hidden = selectedOperation === null;
}

function formatLocalDateTime(value) {
  if (!value || !value.includes("T")) {
    return "Data/hora não informada";
  }
  const [date, time] = value.split("T");
  return `${date.split("-").reverse().join("/")} ${time}`;
}

function describeOperation(operation) {
  const date = DATE_ONLY_DESCRIPTIONS.has(operation.descricao)
    ? operation.data_hora_inicio_data || "Data não informada"
    : formatLocalDateTime(operation.data_hora_inicio);
  const primary = `#${operation.idrotamovim} · ${date} · ${operation.produto || "Produto não informado"}`;
  let details = "";
  switch (operation.descricao) {
    case "CLEAN UP":
      details = `Término ${formatLocalDateTime(operation.data_hora_termino)} · Silo ${operation.silo_origem}`;
      break;
    case "TRANSILAGEM":
      details = `Silo ${operation.silo_origem} → ${operation.silo_destino} · ${
        operation.qtde == null ? "saldo total" : `quantidade ${operation.qtde}`
      }`;
      break;
    case "TRANSFERENCIA":
      details = `${operation.silo_origem || "Sem origem"} → ${
        operation.silo_destino || "Sem destino"
      } · Quantidade ${operation.qtde}`;
      break;
    case "SALDO CLIENTE":
      details = `Quantidade ${operation.qtde} · Retenção ${operation.retencao_tecnica} · ${
        operation.apelido || `Apelido ${operation.apelido_id}`
      }`;
      break;
    case "TRANSFERENCIA DE PROPRIEDADE":
      details = `${operation.apelido_origem || `Apelido ${operation.apelido_id_origem}`} → ${
        operation.apelido_destino || `Apelido ${operation.apelido_id_destino}`
      } · Quantidade ${operation.qtde}`;
      break;
    case "QUEBRA":
    case "VARREDURA":
      details = `Silo ${operation.silo_origem} · Quantidade ${operation.qtde}`;
      break;
  }
  return { primary, details };
}

function renderOperations() {
  operationList.replaceChildren();
  for (const operation of operations) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "route-item supervisor-item";
    button.dataset.operationId = String(operation.idrotamovim);
    button.setAttribute(
      "aria-pressed",
      selectedOperation && String(selectedOperation.idrotamovim) === String(operation.idrotamovim)
        ? "true"
        : "false",
    );
    const summary = describeOperation(operation);
    const primary = document.createElement("span");
    primary.className = "operation-main";
    primary.textContent = summary.primary;
    const details = document.createElement("span");
    details.className = "operation-details";
    details.textContent = summary.details;
    button.append(primary, details);
    operationList.append(button);
  }
}

async function loadOperations() {
  const sequence = ++listSequence;
  const currentDescription = description.value;
  listDescription.textContent = currentDescription;
  listStatus.textContent = "Carregando operações...";
  try {
    const query = new URLSearchParams({ descricao: currentDescription });
    const response = await fetch(`/api/supervisor/rotas?${query}`);
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível carregar as operações.");
    }
    if (sequence !== listSequence) {
      return;
    }
    operations = result.rotas;
    renderOperations();
    listStatus.textContent = operations.length
      ? `${operations.length} operação(ões) deste tipo.`
      : `Nenhuma operação ${currentDescription} cadastrada.`;
  } catch (error) {
    if (sequence === listSequence) {
      listStatus.textContent = error.message;
    }
  }
}

async function loadAliases() {
  try {
    const response = await fetch("/api/supervisor/apelidos");
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível carregar os apelidos.");
    }
    aliases = result.apelidos;
    alias.replaceChildren(new Option("Selecione", ""));
    aliasOrigin.replaceChildren(new Option("Selecione", ""));
    aliasDestination.replaceChildren(new Option("Selecione", ""));
    for (const entry of aliases) {
      alias.add(new Option(entry.apelido, String(entry.id)));
    }
    for (const entry of aliases) {
      aliasOrigin.add(new Option(entry.apelido, String(entry.id)));
      aliasDestination.add(new Option(entry.apelido, String(entry.id)));
    }
    if (selectedOperation?.apelido_id != null) {
      alias.value = String(selectedOperation.apelido_id);
    }
    if (selectedOperation?.descricao === "TRANSFERENCIA DE PROPRIEDADE") {
      aliasOrigin.value = String(selectedOperation.apelido_id_origem);
      aliasDestination.value = String(selectedOperation.apelido_id_destino);
    }
    updateActionButtons();
  } catch (error) {
    alias.replaceChildren(new Option("Apelidos indisponíveis", ""));
    showMessage(error.message, "error");
  }
}

function stateDescription(state) {
  if (state.situacao === "desconhecido") {
    return "situação desconhecida";
  }
  if (state.situacao === "vazio") {
    return `vazio após ${state.esvaziadoPor}`;
  }
  return `ocupado com ${state.produto}`;
}

function sameOriginalTransferContext() {
  return selectedOperation
    && selectedOperation.descricao === "TRANSILAGEM"
    && selectedOperation.data_hora_inicio === startDateTime.value
    && selectedOperation.produto === product.value
    && selectedOperation.silo_origem === origin.value;
}

async function refreshTransferDestinations() {
  const sequence = ++transferSequence;
  eligibleDestinations = [];
  transferSourceValid = false;
  if (description.value !== "TRANSILAGEM") {
    updateActionButtons();
    return;
  }
  destination.disabled = true;
  updateActionButtons();
  if (!startDateTime.value || !product.value || !origin.value) {
    destinationStatus.textContent = "Informe data, produto e silo de origem.";
    destination.replaceChildren(new Option("Selecione produto e origem", ""));
    return;
  }

  const preferredDestination = destination.value || selectedOperation?.silo_destino || "";
  destinationStatus.textContent = "Consultando os silos...";
  try {
    const query = new URLSearchParams({ data_hora: startDateTime.value });
    if (selectedOperation) {
      query.set("exclude_id", selectedOperation.idrotamovim);
    }
    const response = await fetch(`/api/silos?${query}`);
    const result = await response.json();
    if (sequence !== transferSequence) {
      return;
    }
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível consultar os silos.");
    }

    const states = result.silos;
    const originState = states.find((state) => state.silo === origin.value);
    const preserveExisting = sameOriginalTransferContext();
    transferSourceValid = (
      originState.situacao === "ocupado" && originState.produto === product.value
    ) || preserveExisting;

    destination.replaceChildren(new Option("Selecione o destino", ""));
    for (const state of states) {
      if (state.silo === origin.value) {
        continue;
      }
      const compatible = state.situacao === "vazio"
        || (state.situacao === "ocupado" && state.produto === product.value)
        || (preserveExisting && state.silo === selectedOperation.silo_destino);
      const option = new Option(
        `Silo ${state.silo} — ${stateDescription(state)}`,
        state.silo,
      );
      option.disabled = !compatible;
      destination.add(option);
      if (compatible) {
        eligibleDestinations.push(state.silo);
        if (state.silo === preferredDestination) {
          destination.value = state.silo;
        }
      }
    }

    destination.disabled = !transferSourceValid || eligibleDestinations.length === 0;
    if (!transferSourceValid) {
      destinationStatus.textContent =
        `O silo ${origin.value} não está registrado com ${product.value} neste horário.`;
    } else if (eligibleDestinations.length === 0) {
      destinationStatus.textContent = `Não há destino vazio ou com ${product.value}.`;
    } else {
      destinationStatus.textContent = "Destino deve estar vazio ou conter o mesmo produto.";
    }
    updateActionButtons();
  } catch (error) {
    if (sequence === transferSequence) {
      destination.replaceChildren(new Option("Disponibilidade indisponível", ""));
      destination.disabled = true;
      destinationStatus.textContent = error.message;
      eligibleDestinations = [];
      transferSourceValid = false;
      updateActionButtons();
    }
  }
}

function resetEditor() {
  selectedOperation = null;
  description.disabled = false;
  startDateTime.value = "";
  startDate.value = "";
  endDateTime.value = "";
  product.value = "";
  origin.value = "";
  destination.replaceChildren(new Option("Selecione produto e origem", ""));
  destination.disabled = true;
  quantity.value = "";
  retention.value = "";
  alias.value = "";
  aliasOrigin.value = "";
  aliasDestination.value = "";
  transferSourceValid = false;
  eligibleDestinations = [];
  configureFields();
  if (isDateOnly()) {
    startDate.value = currentLocalDate();
  } else {
    startDateTime.value = currentLocalDateTime();
  }
  if (description.value === "CLEAN UP") {
    endDateTime.value = currentLocalDateTime();
  }
  renderOperations();
  void refreshTransferDestinations();
  void loadOperations();
}

function selectOperation(id) {
  const operation = operations.find((entry) => String(entry.idrotamovim) === String(id));
  if (!operation) {
    return;
  }
  selectedOperation = operation;
  description.value = operation.descricao;
  description.disabled = true;
  configureFields();
  if (isDateOnly()) {
    startDate.value = operation.data_hora_inicio_data || "";
  } else {
    startDateTime.value = operation.data_hora_inicio || "";
  }
  endDateTime.value = operation.data_hora_termino || "";
  product.value = operation.produto || "";
  origin.value = operation.silo_origem || "";
  quantity.value = operation.qtde == null ? "" : String(operation.qtde);
  retention.value = operation.retencao_tecnica == null ? "" : String(operation.retencao_tecnica);
  alias.value = operation.apelido_id == null ? "" : String(operation.apelido_id);
  aliasOrigin.value = operation.apelido_id_origem == null
    ? ""
    : String(operation.apelido_id_origem);
  aliasDestination.value = operation.apelido_id_destino == null
    ? ""
    : String(operation.apelido_id_destino);
  destination.value = operation.silo_destino || "";
  renderOperations();
  void refreshTransferDestinations();
  updateActionButtons();
}

function formatReprocessingTargets(targets) {
  return targets.map((target) => {
    const entity = target.silo
      ? `silo ${target.silo}`
      : target.apelido_id !== null && target.apelido_id !== undefined
        ? `apelido_id ${target.apelido_id}`
        : target.descricao || "estoque por clientes";
    return `${entity} desde ${target.reprocessar_desde}`;
  }).join("; ");
}

async function saveOperation() {
  const payload = buildPayload();
  const editing = selectedOperation !== null;
  const response = await fetch(
    editing
      ? `/api/supervisor/rotas/${selectedOperation.idrotamovim}`
      : "/api/supervisor/rotas",
    {
      method: editing ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.erro || "Não foi possível salvar a operação.");
  }
  showMessage(
    `${editing
      ? `Operação #${result.idrotamovim} alterada.`
      : `Operação #${result.idrotamovim} cadastrada.`} `
      + `Checkpoint registrado: ${formatReprocessingTargets(result.reprocessar)}. O recálculo do estoque foi iniciado.`,
    "success",
  );
  resetEditor();
}

async function deleteOperation() {
  if (!selectedOperation) {
    return;
  }
  const confirmed = window.confirm(
    `Excluir a operação ${selectedOperation.descricao} #${selectedOperation.idrotamovim}?`,
  );
  if (!confirmed) {
    return;
  }
  deleteButton.disabled = true;
  try {
    const response = await fetch(
      `/api/supervisor/rotas/${selectedOperation.idrotamovim}`,
      { method: "DELETE" },
    );
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.erro || "Não foi possível excluir a operação.");
    }
    showMessage(
      `Operação #${result.idrotamovim} excluída. Checkpoint registrado: ${
        formatReprocessingTargets(result.reprocessar)
      }. O recálculo do estoque foi iniciado.`,
      "success",
    );
    resetEditor();
  } catch (error) {
    showMessage(error.message, "error");
    deleteButton.disabled = false;
  }
}

const isHttpServer = location.protocol === "http:";

if (isHttpServer) {
  serverWarning.hidden = true;
  configureFields();
  startDateTime.value = currentLocalDateTime();
  endDateTime.value = currentLocalDateTime();
  description.addEventListener("change", resetEditor);
  for (const input of [
    startDateTime,
    startDate,
    endDateTime,
    product,
    origin,
    quantity,
    retention,
    alias,
    aliasOrigin,
    aliasDestination,
  ]) {
    input.addEventListener("input", updateActionButtons);
    input.addEventListener("change", updateActionButtons);
  }
  for (const input of [startDateTime, product, origin]) {
    input.addEventListener("change", refreshTransferDestinations);
  }
  destination.addEventListener("change", updateActionButtons);
  refreshListButton.addEventListener("click", loadOperations);
  operationList.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-operation-id]");
    if (button) {
      selectOperation(button.dataset.operationId);
    }
  });
  cancelEditButton.addEventListener("click", resetEditor);
  deleteButton.addEventListener("click", deleteOperation);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) {
      return;
    }
    if (
      description.value === "TRANSILAGEM"
      && (!transferSourceValid || !eligibleDestinations.includes(destination.value))
    ) {
      showMessage("Confira a compatibilidade dos silos de origem e destino.", "error");
      return;
    }
    submitButton.disabled = true;
    message.hidden = true;
    try {
      await saveOperation();
    } catch (error) {
      showMessage(error.message, "error");
      updateActionButtons();
    }
  });
  void loadAliases();
  void loadOperations();
  void refreshTransferDestinations();
} else {
  listStatus.textContent = "Abra a aplicação pelo endereço local indicado acima; não use o arquivo diretamente.";
}
