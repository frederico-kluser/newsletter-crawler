// =============================================================================
// Frescor do acervo — quem ganha a borda de acento + o selo "NOVO" no site.
// =============================================================================
// DEFINIÇÃO (fechada com o dono, 2026-12-04): NOVO = as notícias das ÚLTIMAS 48 h do acervo — a data
// mais nova do snapshot e a véspera. A âncora é o PRÓPRIO dado (`max date_iso`), nunca o relógio do
// visitante nem a data do deploy. Por quê:
//   • o site é um snapshot exportado 1×/dia às 05:00 e o crawl do dia pode trazer ZERO item novo
//     (04/12/2026: 0 salvos) — uma regra "hoje" deixaria o site sem NENHUM destaque;
//   • ancorada na base, a faixa mais fresca SEMPRE aparece marcada e a marcação envelhece junto com
//     o conteúdo (nunca "mente" para o passado distante);
//   • 48 h (e não só o dia mais novo) porque o lote de uma coleta costuma atravessar duas datas (o
//     agregador publica a issue de ontem e os itens caem hoje).
//
// PURO de propósito (zero React/DOM): é o mesmo módulo que o `node --test` importa (raiz e webapp) e
// que o Vite empacota. Datas por aritmética UTC de YYYY-MM-DD — `new Date('2026-12-02')` em fuso
// negativo (Brasil) cai no dia anterior, o mesmo motivo do split manual em lib/format.js.

export const NEW_WINDOW_DAYS = 1; // recuo a partir da âncora ⇒ janela de 2 dias de calendário (48 h)

const DAY_MS = 86_400_000;

/** YYYY-MM-DD (ou ISO completo) → dias desde a epoch em UTC; null se não for data plausível. */
export function dayNumber(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const t = Date.UTC(year, month - 1, day);
  return Number.isFinite(t) ? Math.round(t / DAY_MS) : null;
}

/** Número de dia → YYYY-MM-DD ('' quando não há dia). */
export function dayIso(day) {
  if (!Number.isFinite(day)) return null;
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Dia (UTC) de um instante ISO — teto de sanidade contra data de scrape no futuro. */
function instantDayNumber(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? Math.floor(ms / DAY_MS) : null;
}

/**
 * Mapa de frescor do snapshot.
 *
 * @param {Array<{id:number,date_iso?:string}>} articles artigos do snapshot (pode ser null no load)
 * @param {{generatedAt?:string}|null} meta meta do snapshot — só para o teto de sanidade
 * @returns {{anchor:string|null, cutoff:string|null, ids:Set<number>, isEmpty:boolean}}
 *   `anchor`  data mais nova considerada (YYYY-MM-DD) · `cutoff` início da janela (anchor − 1 dia)
 *   `ids`     ids marcados como NOVO · `isEmpty` nenhum artigo com data válida
 */
export function computeFreshness(articles, meta = null) {
  const list = Array.isArray(articles) ? articles : [];
  const ids = new Set();
  const generatedDay = instantDayNumber(meta?.generatedAt);
  // +1 dia de folga: fuso do export (UTC) × data do item. Acima disso é data absurda de scrape
  // (não pode puxar a âncora e marcar o acervo inteiro como velho).
  const cap = generatedDay == null ? Infinity : generatedDay + 1;

  let anchor = null;
  for (const a of list) {
    const day = dayNumber(a?.date_iso);
    if (day == null || day > cap) continue;
    if (anchor == null || day > anchor) anchor = day;
  }
  if (anchor == null) return { anchor: null, cutoff: null, ids, isEmpty: true };

  const cutoff = anchor - NEW_WINDOW_DAYS;
  for (const a of list) {
    const day = dayNumber(a?.date_iso);
    if (day == null || day > cap) continue;
    if (day >= cutoff) ids.add(a.id);
  }
  return { anchor: dayIso(anchor), cutoff: dayIso(cutoff), ids, isEmpty: ids.size === 0 };
}

