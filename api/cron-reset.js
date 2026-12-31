import { isAuthenticated, json, tupiRequest, getStationStatus, lockReason } from "./_lib.js";

// ======================================================================
//  REINÍCIO AGENDADO DA MADRUGADA
//  Para mudar a lista, edite aqui (ou crie a variável SCHEDULED_STATIONS
//  no Vercel com os IDs separados por vírgula, que tem prioridade).
// ======================================================================
const DEFAULT_STATIONS = [
  "CPZON50",  // Posto Pium
  "CPZON66",  // Pichilau Messias
  "CPZON86",  // Agnelo Cohabinal
  "CPZON90",  // Shopping Cidade Verde
  "CPZON95",  // Ale Rota do Sol
  "CPZON96",  // Shopping Cidade Jardim
  "CPZON16",  // Ale Emaús
  "CPZON21",  // Odon
  "CPZON94",  // JM Potiguares
  "CPZON92",  // Ale Emaús 2
  "CPZON83",  // Favorito Roberto Freire
  "CPZON91",  // PG Macaíba
  "CPZON97",  // Frei Damião
  "CPZON98",  // Planalto
  "CPZON108", // Mister Hull
  "CPZON25",  // PG Roberto Freire
  "CPZON81",  // Shell São Luiz II
  "CPZON82",  // Geely Redenção
  "CPZON113", // Odon 2
];

// Se a estação reconectou há menos que isso, considera que já foi reiniciada
// nesta madrugada (usado pela 2ª passada, que tenta de novo as que estavam em uso).
const RECENT_REBOOT_HOURS = Number(process.env.RECENT_REBOOT_HOURS || 2);
const CONCURRENCY = 4;

function stationList() {
  const env = (process.env.SCHEDULED_STATIONS || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return env.length ? env : DEFAULT_STATIONS;
}

function fmtBR(iso) {
  return new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

async function processStation(id, panelById, dryRun) {
  const p = panelById.get(id);
  if (!p) return { stationId: id, outcome: "nao_encontrada", detail: "Não está na lista da Tupi" };

  const name = p.name || "";
  if (p.disconnectionTimestamp) {
    return { stationId: id, name, outcome: "pulada_desconectada", detail: `Desconectada desde ${fmtBR(p.disconnectionTimestamp)}` };
  }
  if (p.connectionTimestamp) {
    const ageH = (Date.now() - new Date(p.connectionTimestamp).getTime()) / 3600000;
    if (ageH >= 0 && ageH < RECENT_REBOOT_HOURS) {
      return { stationId: id, name, outcome: "pulada_ja_reiniciada", detail: `Reconectou às ${fmtBR(p.connectionTimestamp)}` };
    }
  }

  // Trava: consulta ao vivo imediatamente antes de enviar
  const st = await getStationStatus(id);
  if (!st.found) return { stationId: id, name, outcome: "nao_encontrada", detail: "Estado não encontrado" };
  const reason = lockReason(st);
  if (reason) return { stationId: id, name, outcome: "pulada_em_uso", detail: reason };

  if (dryRun) return { stationId: id, name, outcome: "seria_reiniciada", detail: "Livre (simulação, nada foi enviado)" };

  const r = await tupiRequest("POST", `ocpp16/reset/${encodeURIComponent(id)}`, { type: "Hard" });
  const result = r.data?.result ?? null;
  if (!r.ok) return { stationId: id, name, outcome: "erro", detail: `Tupi HTTP ${r.status}` };
  return { stationId: id, name, outcome: result === "Accepted" ? "reiniciada" : "recusada", detail: `Resposta: ${result || "?"}` };
}

async function runPool(items, worker) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await worker(items[idx]); }
      catch (e) { out[idx] = { stationId: items[idx], outcome: "erro", detail: e.message }; }
    }
  }));
  return out;
}

export default async function handler(req, res) {
  const auth = req.headers.authorization || "";
  const isCron = !!process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`;
  const isTeam = isAuthenticated(req);
  if (!isCron && !isTeam) return json(res, 401, { error: "Não autorizado" });

  // Pela equipe (navegador): simulação por padrão; ?executar=1 envia de verdade.
  const q = new URL(req.url, "http://x").searchParams;
  const dryRun = isCron ? false : q.get("executar") !== "1";

  const startedAt = new Date().toISOString();
  try {
    const r = await tupiRequest("GET", "stations");
    if (!r.ok) throw new Error(`A Tupi respondeu ${r.status} ao listar estações`);
    const list = Array.isArray(r.data) ? r.data : r.data?.stations || r.data?.data || [];
    const panelById = new Map(list.filter((s) => s?.stationId).map((s) => [String(s.stationId).toUpperCase(), s]));

    const results = await runPool(stationList(), (id) => processStation(id, panelById, dryRun));
    const resumo = results.reduce((acc, x) => ((acc[x.outcome] = (acc[x.outcome] || 0) + 1), acc), {});

    const report = { event: "cron_reset", origem: isCron ? "agendamento" : "equipe", simulacao: dryRun, startedAt, resumo, results };
    console.log(JSON.stringify(report));
    return json(res, 200, report);
  } catch (e) {
    console.error(JSON.stringify({ event: "cron_reset_error", startedAt, error: e.message }));
    return json(res, 500, { error: e.message });
  }
}
