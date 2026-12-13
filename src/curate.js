// Curadoria por IA de uma issue/roundup de agregador: a página é convertida p/ markdown
// (Readability, já sem nav/rodapé), dividida em chunks processados por agentes Flash EM
// PARALELO, e cada ITEM curado ({url,title,kind,section,blurb}) é CADASTRADO já aqui — com o
// blurb do próprio agregador como conteúdo inicial. O fetch do alvo vira ENRIQUECIMENTO
// (needs_enrich=1): se o alvo for raso/bloqueado (ferramentas!), a informação não se perde.
import { db, stmts } from './db.js';
import { devTrace, devTraceEnabled, devTraceErr } from './devtrace.js';
import {
  extractArticleAsync, htmlToMarkdown, pruneForLLM, extractPublishedDate, cpuParse, capHtml,
  linksInHtml, ensurePlainText,
} from './clean.js';
import { curateRoundupItems, curateLeftoverLinks } from './llm.js';
import { logEvent } from './events.js';
import { normalizeUrl, isPlausibleUrl, hostOf, parseDate, clampFutureDate, sha256, warn, debug } from './util.js';
import { CURATE_CHUNK_CHARS, ENRICH_MAX_ATTEMPTS } from './config.js';

// Backstop DETERMINÍSTICO de patrocínio/vaga: o rótulo do LLM é clampado p/ 'news' quando
// desconhecido (fail-open p/ salvar), então marcas explícitas de anúncio pago forçam o kind
// aqui — um sponsor nunca vira "notícia" por deslize do modelo.
const SPONSOR_RE = /\bsponsor(?:ed|ship)?\b|\bpatrocin|\bpublieditorial\b/i;
const JOB_RE = /\bclassifieds?\b|\bhiring\b|\bvaga(s)?\b|\bjob board\b/i;
const SAVED_KINDS = new Set(['news', 'tool', 'release']);
// Âncoras genéricas que denunciam link SECUNDÁRIO (vive dentro do blurb de outro item).
const GENERIC_ANCHOR_RE =
  /^(demo\.?|release notes?\.?|changelog|docs?|documentation|more info\.?|info|here|link|website|homepage|github|announcement|blog|details)$/i;

// Teto ABSOLUTO do passe de cobertura: o passe é UMA chamada de recall, nunca outra coleta do
// arquivo — página com dezenas de milhares de links fica muito acima dele e é pulada (como antes).
const COVERAGE_MAX_LEFT = 600;
// Multiplicador do teto ESCALADO: calibrado pela evidência do TWIR (docs/sources/this-week-in-
// rust.md §3) — ~239 links externos no corpo bruto e 15–40 itens emitidos → leftovers ~90–224;
// emitted*20 cobre o pior caso (15 emitidos → teto 300 ≥ 224 leftovers) com margem p/ edições
// maiores, e o piso de 40 preserva o comportamento antigo nas fontes pequenas.
const COVERAGE_LEFT_MULT = 20;

/** Teto do passe de cobertura dado o nº de itens que o 1º passe emitiu (puro/testável). */
export function coverageLeftoverCeiling(emitted) {
  return Math.min(COVERAGE_MAX_LEFT, Math.max(40, emitted * COVERAGE_LEFT_MULT));
}

/**
 * A curadoria ATRAVESSOU a edição e não registrou NADA? (puro/testável)
 *
 * `saved === 0 && dup === 0` = a edição não deixou UM único item no banco: nem novo, nem já
 * conhecido. É o sinal de que os itens reais foram rotulados com um kind NÃO-salvável (`other` é
 * permitido no prompt p/ nav/social — o modelo pode jogar uma edição inteira ali quando o 1º
 * passe degenera) e/ou de que o passe de cobertura, que os recuperaria, caiu (`JSON inválido`).
 *
 * Medido no This Week in Rust #681 (09/12/2026): 16 itens reais → `other`, cobertura inválida,
 * `itemsTotal:0` — e o chamador (`processRoundup`) tratava o resumo como SUCESSO e retornava,
 * engolindo a edição. Como `frontier.state='done'` + `isUrlKnown` impedem que a URL volte, a perda
 * era PERMANENTE e silenciosa (o site ficou 11 dias sem nada novo do TWR).
 *
 * Não é perda: curadoria ausente (null/falha total — o chamador já cai no fluxo de links),
 * `belowFloor` (issue antiga, descartada de propósito), e qualquer caso com item salvo ou já
 * conhecido (dup) — aí a edição está representada no acervo.
 */
export function curationLost(cur) {
  if (!cur || cur.belowFloor) return false;
  return (cur.saved || 0) === 0 && (cur.dup || 0) === 0;
}

/**
 * Item recuperado pelo passe de cobertura só entra com TÍTULO próprio e não-genérico. Régua:
 * - Título genérico (âncora de link secundário — demo, docs, "release notes", github…) → fora SEMPRE.
 * - Com blurb real (>= 30 chars, o comentário do agregador — padrão do item de destaque): entra.
 * - SEM blurb (item de LISTA PURA, ex.: TWIR `<li><a href>Title</a></li>` sem comentário): entra
 *   se o título for específico (>= 6 chars e não-genérico) — na lista pura o título É o item.
 * - Blurb presente porém raso (< 30): segue fora (comentário de passagem não qualifica o link).
 */
export function isRealRecoveredItem(it) {
  const title = (it.title || '').trim();
  if (GENERIC_ANCHOR_RE.test(title)) return false;
  if (title.length < 6) return false;
  const blurb = (it.blurb || '').trim();
  return blurb.length >= 30 || blurb.length === 0;
}

/** Divide o markdown em chunks de até `max` chars SEM cortar um item (quebra em linha vazia). */
export function chunkMarkdown(md, max = CURATE_CHUNK_CHARS) {
  const text = String(md || '').trim();
  if (text.length <= max) return text ? [text] : [];
  const blocks = text.split(/\n{2,}/);
  const chunks = [];
  let cur = '';
  for (const b of blocks) {
    const candidate = cur ? `${cur}\n\n${b}` : b;
    if (candidate.length > max && cur) {
      chunks.push(cur);
      cur = b.length > max ? b.slice(0, max) : b; // bloco patológico maior que o chunk: trunca
    } else {
      cur = candidate.length > max ? candidate.slice(0, max) : candidate;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// Palavras que denunciam um RÓTULO DE SEÇÃO de newsletter (linha curta, com/sem emoji/negrito).
const SECTION_WORDS =
  /\b(in brief|code (?:&|and) tools|tools|releases?|news|elsewhere|classifieds?|jobs?|community|quick (?:bytes|hits|links)|in other news|from (?:our )?sponsor|opinion|tutorials?|articles?)\b/i;

/** O título de seção desta linha (heading markdown / negrito / rótulo curto conhecido) ou null. */
export function sectionTitleOf(line) {
  const s = String(line || '').trim();
  if (!s || s.length > 60) return null;
  // Linha com URL/link markdown é um ITEM, nunca um rótulo de seção — sem este guard, um
  // heading de item ("## [Deno 2.9](url)") virava "seção" e fatiava o item p/ fora do contexto.
  if (/https?:|\]\(/i.test(s)) return null;
  let m = s.match(/^#{1,6}\s+(.+?)\s*#*$/); // heading ATX (## Code & Tools)
  if (m) return m[1].replace(/\*\*/g, '').trim();
  m = s.match(/^\*\*(.{2,48}?):?\*\*$/); // linha só com negrito (**IN BRIEF:**)
  if (m) return m[1].trim();
  // "🛠 Code & Tools" solto: tira markdown, emoji/símbolo à esquerda e ':' à direita.
  const stripped = s
    .replace(/[*_>#`]/g, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[:\s]+$/, '')
    .trim();
  // Terminou como frase ([.!?]) é prosa ("More news next week."), não rótulo de seção.
  if (/[.!?…]$/.test(stripped)) return null;
  if (stripped.length >= 2 && stripped.length <= 40 && SECTION_WORDS.test(stripped)) {
    return stripped;
  }
  return null;
}

/**
 * Divide a edição SEMPRE por SEÇÃO (News/Tools/Releases/IN BRIEF…), 1 fatia por seção — assim
 * há paralelismo intra-edição mesmo em issue pequena, e cada agente recebe um hint do tipo de
 * conteúdo. O conteúdo ANTES da 1ª seção (destaques do topo, sem heading) é uma fatia "intro".
 * Sem seções detectáveis (< 2), cai p/ chunk por tamanho. Seção maior que o teto é sub-chunkada.
 * Retorna [{section, text}]. MAX_SECTIONS evita um flood patológico de micro-agentes.
 */
const MAX_SECTIONS = 12;
export function splitIntoSections(md, { maxChars = CURATE_CHUNK_CHARS } = {}) {
  const text = String(md || '').trim();
  if (!text) return [];
  const lines = text.split('\n');
  const marks = [];
  for (let i = 0; i < lines.length; i++) {
    const title = sectionTitleOf(lines[i]);
    if (title) marks.push({ idx: i, title });
  }
  if (marks.length < 2 || marks.length > MAX_SECTIONS) {
    return chunkMarkdown(text, maxChars).map((c) => ({ section: null, text: c }));
  }
  const out = [];
  const push = (section, body) => {
    const b = body.trim();
    if (b.length < 20) return;
    if (b.length > maxChars) for (const c of chunkMarkdown(b, maxChars)) out.push({ section, text: c });
    else out.push({ section, text: b });
  };
  if (marks[0].idx > 0) push(null, lines.slice(0, marks[0].idx).join('\n')); // intro (destaques)
  for (let m = 0; m < marks.length; m++) {
    const end = m + 1 < marks.length ? marks[m + 1].idx : lines.length;
    push(marks[m].title, lines.slice(marks[m].idx, end).join('\n'));
  }
  return out.length ? out : chunkMarkdown(text, maxChars).map((c) => ({ section: null, text: c }));
}

/**
 * Consolida a saída dos chunks: normaliza/absolutiza URLs, descarta links internos do próprio
 * agregador (nav/self), aplica o backstop de sponsor/job e deduplica por URL canônica.
 * Puro/testável. Retorna { items, skipped, issueDateRaw }.
 */
export function consolidateItems(results, { baseUrl }) {
  const host = hostOf(baseUrl);
  const seen = new Map();
  const skipped = { sponsor: 0, job: 0, other: 0, internal: 0, invalid: 0 };
  let issueDateRaw = null;

  for (const r of results) {
    if (!issueDateRaw && parseDate(r?.issue_date)) issueDateRaw = String(r.issue_date).trim();
    for (const it of r?.items || []) {
      const abs = normalizeUrl(it.url, baseUrl);
      // isPlausibleUrl: o `new URL()` engole os placeholders de truncamento do agregador
      // ("github.com/...", "https://..") que o LLM ecoa do texto — 32 artigos lixo publicados
      // antes deste guard (medido 2026-10-10). Conta como `invalid` (auditável).
      if (!abs || !/^https?:/i.test(abs) || !isPlausibleUrl(abs)) {
        skipped.invalid++;
        continue;
      }
      if (hostOf(abs) === host) {
        skipped.internal++; // link interno da própria newsletter (nav, edição anterior…)
        continue;
      }
      let kind = it.kind;
      const hay = `${it.title || ''} ${it.section || ''} ${it.blurb || ''}`;
      if (SPONSOR_RE.test(hay)) kind = 'sponsor';
      else if (kind !== 'job' && JOB_RE.test(it.section || '')) kind = 'job';
      if (!SAVED_KINDS.has(kind)) {
        skipped[kind] = (skipped[kind] || 0) + 1;
        continue;
      }
      if (!seen.has(abs)) {
        // Guarda de texto puro: o blurb (e às vezes o título) do agregador pode vir com marcação
        // do LLM. É a rede PRIMÁRIA das notícias — o blurb vira o conteúdo definitivo do item que
        // nunca enriquece, e é a fonte preferida do snippet no buscador (db.js coalesce blurb).
        seen.set(abs, {
          url: abs,
          title: ensurePlainText(String(it.title || '')).replace(/\s+/g, ' ').trim(),
          kind,
          section: it.section ? String(it.section).replace(/\s+/g, ' ').trim() : null,
          blurb: it.blurb ? ensurePlainText(String(it.blurb)).replace(/\s+/g, ' ').trim() : null,
        });
      }
    }
  }
  return { items: [...seen.values()], skipped, issueDateRaw };
}

/**
 * Classifica uma supressão de dedup do INSERT OR IGNORE: `'url'` = a URL já tem linha (skip
 * correto — já capturámos este link); `'hash'` = URL nova suprimida por COLISÃO de content_hash
 * (o `twin` é a URL do artigo que ocupou o hash — a única perda real da dedup, e o `ncrawl audit`
 * lista-a). Testável direto sobre o DB.
 */
export function dupAttribution(url, content) {
  const byUrl = stmts.getArticleByUrl.get(url);
  if (byUrl) return { by: 'url', twin: null };
  const byHash = stmts.getArticleByHash.get(sha256(content));
  return { by: 'hash', twin: byHash ? (stmts.getArticleUrlById.get(byHash.id)?.url ?? null) : null };
}

/**
 * Curadoria completa de uma issue: chunks -> agentes paralelos -> consolidação -> cadastro +
 * enfileiramento do enriquecimento. Retorna um resumo, {belowFloor:true} quando a issue é
 * anterior ao piso --since, ou null p/ o chamador cair no fluxo antigo (página sem corpo).
 */
export async function curateRoundup({ html, url, source, runId = null, depth = 0, sinceDate = null, issueDate: issueDateFromListing = null, signal = null }) {
  const ev = { runId, sourceId: source?.id ?? null, url };
  const capped = capHtml(html);
  const art = await extractArticleAsync(capped, url); // JSDOM no pool de workers
  const md = art?.content
    ? htmlToMarkdown(art.content)
    : await cpuParse(() => pruneForLLM(capped));
  if (!md || md.trim().length < 200) return null; // sem corpo curável: fluxo antigo decide

  // Por SEÇÃO em PARALELO: 1 agente por seção (News/Tools/Releases/…) — mais paralelismo intra-
  // edição e um hint especializado por agente. A lane llm do governador admite quantos couberem.
  const sections = splitIntoSections(md);
  devTrace('curate.sections', { url, count: sections.length, titles: sections.map((s) => s.section) });
  const settled = await Promise.allSettled(
    sections.map((sec, i) =>
      curateRoundupItems({
        markdown: sec.text,
        baseUrl: url,
        section: sec.section,
        part: sections.length > 1 ? `${i + 1}/${sections.length}` : null,
        signal,
      }),
    ),
  );
  const results = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') results.push(s.value);
    else if (s.reason?.code === 'BUDGET_EXCEEDED') throw s.reason; // job volta a pending
    else {
      devTraceErr('curate.section_failed', s.reason, { url });
      warn(`curadoria: seção falhou (${url}): ${s.reason?.message}`);
    }
  }
  devTrace('curate.items', {
    url,
    ok: results.length,
    failed: sections.length - results.length,
    counts: results.map((r) => r?.items?.length ?? 0),
  });
  if (!results.length) return null; // todas as seções falharam: fluxo antigo

  const { items, skipped, issueDateRaw } = consolidateItems(results, { baseUrl: url });

  // Cobertura determinística (recall do curador não é garantido): links externos do CORPO que
  // nenhum item emitido cobriu viram um passe extra — um agente decide o que é item real que
  // FALTOU vs link secundário/patrocínio. Pega omissões como itens "do meio" pulados pelo LLM.
  const emitted = new Set();
  for (const r of results) {
    for (const it of r?.items || []) {
      const abs = normalizeUrl(it.url, url);
      if (abs) emitted.add(abs);
    }
  }
  // IMPORTANTE: o diff usa o HTML BRUTO da página, não o corpo do Readability — o Readability
  // às vezes DESCARTA blocos reais vizinhos de anúncio (observado ao vivo: 3 destaques da
  // issue sumiam do corpo e, por isso, nem apareciam como leftovers). Links de rodapé/social
  // externos que entram aqui são classificados como secundários pelo agente + pós-filtro.
  const leftovers = [];
  {
    const host = hostOf(url);
    const seenBody = new Set();
    const bodyLinks = await cpuParse(() => linksInHtml(capped, url)); // cheerio: cede o loop
    for (const l of bodyLinks) {
      const abs = normalizeUrl(l.url, url);
      if (!abs || !/^https?:/i.test(abs) || hostOf(abs) === host) continue;
      if (seenBody.has(abs) || emitted.has(abs)) continue;
      seenBody.add(abs);
      leftovers.push({ url: abs, anchor: (l.title || '').trim() });
    }
  }
  let recovered = 0;
  const coverage = { recoveredUrls: [], filteredUrls: [], otherUrls: [] };
  // Teto do passe: ESCALA com o que o 1º passe emitiu (mais emitido → menos leftover esperado;
  // emissão ~zero de página grande não vira re-coleta) e NUNCA passa do teto absoluto COVERAGE_MAX_LEFT.
  if (leftovers.length && leftovers.length <= coverageLeftoverCeiling(emitted.size)) {
    try {
      // Contexto do passe = HTML PODADO da página INTEIRA (não o corpo Readability): os blocos
      // que o Readability descartou — exatamente os dos itens omitidos — precisam estar visíveis,
      // senão o agente conclui "secundário" por não achar o bloco do link.
      const pageContext = await cpuParse(() => pruneForLLM(capped));
      const extra = await curateLeftoverLinks({
        pageContext: pageContext.slice(0, CURATE_CHUNK_CHARS), baseUrl: url, leftovers, signal,
      });
      const cons2 = consolidateItems([{ issue_date: null, items: extra.items }], { baseUrl: url });
      devTrace('curate.coverage', { url, leftovers: leftovers.length, recovered: extra.items?.length ?? 0 });
      const realUrls = new Set(cons2.items.map((i) => i.url));
      for (const l of leftovers) if (!realUrls.has(l.url)) coverage.otherUrls.push(l.url);
      for (const it of cons2.items) {
        // Régua determinística do passe de cobertura: item REAL recuperado tem o comentário do
        // agregador (blurb) e título próprio — âncora genérica ("Demo.", "Release notes") ou
        // sem blurb é link secundário promovido indevidamente pelo agente -> fora.
        if (!isRealRecoveredItem(it)) {
          skipped.other = (skipped.other || 0) + 1;
          coverage.filteredUrls.push(it.url);
          continue;
        }
        if (!items.some((x) => x.url === it.url)) {
          items.push(it);
          recovered++;
          coverage.recoveredUrls.push(it.url);
        }
      }
      for (const [k, n] of Object.entries(cons2.skipped)) {
        if (k !== 'internal' && k !== 'invalid') skipped[k] = (skipped[k] || 0) + n;
      }
    } catch (e) {
      if (e?.code === 'BUDGET_EXCEEDED') throw e;
      warn(`passe de cobertura falhou (${url}): ${e.message} — seguindo com os itens do 1º passe`);
    }
  }
  // Trace auditável do funil de cobertura: QUAIS urls ficaram de fora e o veredito de cada um
  // (recuperado | filtrado pela régua | secundário) — sem isso uma omissão é indiagnosticável.
  logEvent({
    ...ev, stage: 'curate', status: 'coverage',
    detail: {
      bodyLinks: emitted.size + leftovers.length,
      leftovers: leftovers.map((l) => l.url),
      recovered: coverage.recoveredUrls,
      filtered: coverage.filteredUrls,
      secondary: coverage.otherUrls,
    },
  });

  // Data da issue: PAR da LISTAGEM (issueDate — AUTORITATIVA, vem do frontier.discovered_date
  // via processRoundup; a listagem exibe a data real) -> curadoria (issue_date que o modelo viu
  // na página) -> metadados/texto da página (extractPublishedDate). É a âncora temporal dos
  // itens (um item curado pertence à SEMANA da issue, mesmo que o alvo tenha data própria mais
  // antiga). clampFutureDate: a âncora vale p/ TODOS os itens da issue, então uma data futura
  // errada aqui cravaria a issue inteira no topo do site.
  const issueDate = clampFutureDate(issueDateFromListing || issueDateRaw || extractPublishedDate(capped));
  const d = parseDate(issueDate);
  if (sinceDate && d && d < sinceDate) {
    logEvent({ ...ev, stage: 'curate', status: 'skip', detail: { reason: 'below-since', issueDate } });
    return { belowFloor: true, issueDate };
  }

  const byKind = { news: 0, tool: 0, release: 0 };
  let saved = 0;
  let dup = 0;
  let enqueued = 0;
  // Escritas em LOTE: cadastro de todos os itens + enfileiramentos numa ÚNICA transação (o loop
  // é síncrono; better-sqlite3 exige transação síncrona). Corta o fsync por item. logEvent aqui
  // só empilha no buffer (não escreve), então é seguro dentro da transação.
  const applyItems = db.transaction(() => {
    for (const it of items) {
      // Conteúdo inicial = título + blurb DO AGREGADOR (fica como registro definitivo se o alvo
      // for raso/bloqueado). Título no hash: releases recorrentes repetem o blurb entre semanas.
      const content = it.blurb ? `${it.title} — ${it.blurb}` : it.title;
      const res = stmts.insertArticle.run({
        source_id: source?.id ?? null,
        url: it.url,
        title: it.title,
        content,
        content_hash: sha256(content),
        published_at: issueDate || null,
        run_id: runId,
        kind: it.kind,
        issue_url: url,
        section: it.section,
        blurb: it.blurb,
        content_source: 'aggregator',
        cleaned: 0,
        needs_enrich: 1,
      });
      if (res.changes > 0) {
        saved++;
        byKind[it.kind] = (byKind[it.kind] || 0) + 1;
        logEvent({
          ...ev, url: it.url,
          stage: 'item', status: 'saved',
          detail: { kind: it.kind, section: it.section, title: it.title, issue: url },
        });
      } else {
        dup++;
        // PORQUE é dup? URL já capturada (skip correto — "já pegámos este link") ou COLISÃO de
        // content_hash (URL NOVA suprimida por já haver outro artigo com o MESMO conteúdo — a
        // única perda real da dedup). O `by`/`twin` do evento é o que o `ncrawl audit` usa para
        // separar "pulado corretamente" de "perdido" e mostrar contra quem colidiu.
        const { by, twin } = dupAttribution(it.url, content);
        logEvent({
          ...ev, url: it.url,
          stage: 'item', status: 'dup',
          detail: { issue: url, by, twin },
        });
        // Registro antigo ainda sem corpo (run anterior falhou)? Re-ativa o job de enriquecimento
        // — exceto quem estourou o teto de tentativas (alvo morto/PDF: mantém o blurb, fail-open).
        const prev = stmts.getArticleFullByUrl.get(it.url);
        if (prev?.needs_enrich && (ENRICH_MAX_ATTEMPTS <= 0 || (prev.enrich_attempts || 0) < ENRICH_MAX_ATTEMPTS)) {
          stmts.requeueUrl.run(it.url);
        } else {
          continue; // já completo ou no teto: nem re-enfileira
        }
      }
      if (stmts.enqueue.run(it.url, 'article', url, source?.id ?? null, depth + 1, issueDate || null).changes > 0) enqueued++;
    }
  });
  applyItems();
  for (const [k, n] of Object.entries(skipped)) {
    if (n > 0) logEvent({ ...ev, stage: 'item', status: 'skipped', detail: { kind: k, count: n, issue: url } });
  }

  const summary = {
    itemsTotal: items.length, saved, dup, enqueued, byKind, skipped, recovered,
    sections: sections.length, sectionNames: sections.map((s) => s.section).filter(Boolean),
    issueDate: issueDate || null,
  };
  logEvent({ ...ev, stage: 'curate', status: 'ok', detail: summary });
  debug(`curadoria ${url}: ${JSON.stringify(summary)}`);
  return summary;
}
