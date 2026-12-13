// Orquestração: frontier, processamento de jobs, varredura de arquivo e paginação.
import * as cheerio from 'cheerio';
import { stmts } from './db.js';
import { fetchSmart, checkRobots } from './fetch.js';
import {
  pruneForLLM, extractArticleAsync, fallbackTitle, readableLinksAsync, linksInHtml, isBlockedPage,
  extractPublishedDate, cpuParse, capHtml, applyJunkSpans, ensurePlainText, htmlToMarkdown,
  htmlBlockText, prunePageFrame, detectTruncatedEnd, stripTrailingTrigger, githubReleaseText,
  isGithubUrl, looksLikeJson, isErrorPage,
} from './clean.js';
import {
  getCachedSelector, putSelector, validateLinkSelector, applyLinkSelector,
  applyLinkSelectorWithDates, validateContentSelector,
} from './selectors.js';
import {
  deriveLinkSelector, deriveContentSelector, deriveNextLink, deriveDateSelector,
  extractLinksItemByItem, extractArticleViaLLM, extractRoundupLinks, cleanArticleContent,
} from './llm.js';
import { curateRoundup, curationLost } from './curate.js';
import { logEvent } from './events.js';
import { emitRunEvent } from './run-events.js';
import { devTrace } from './devtrace.js';
import { inStage, dateSeen, floorHit, bump } from './progress.js';
import { abortErrorOf } from './deadline.js';
import { isSubstack, substackArchive } from './substack.js';
import { isRundown, rundownArchive } from './therundown.js';
import {
  normalizeUrl, isPlausibleUrl, sha256, domainSig, hostOf, parseDate, clampFutureDate, log, warn, errorLog, debug,
  isRefusalText,
} from './util.js';
import {
  HAS_LLM, RESPECT_ROBOTS, MAX_CRAWL_DEPTH, ROUNDUP_MIN_LINKS, providerInfo,
  ARTICLE_ROUNDUP_MIN_LINKS, ARTICLE_ROUNDUP_MAX_LINKS, ROUNDUP_MAX_PROSE_CHARS,
  CURATE_ROUNDUPS, CLEAN_BEFORE_SAVE, CLEAN_MAX_CHARS, stageModel,
} from './config.js';

export function enqueue(url, kind, fromUrl, sourceId, depth = 0, discoveredDate = null) {
  const n = normalizeUrl(url, fromUrl);
  if (!n) return false;
  // Rede de segurança p/ placeholders de truncamento ("github.com/...", "https://.."): o
  // normalizeUrl aceita tudo o que o `new URL()` aceita — o isPlausibleUrl filtra o que nunca
  // pode ser alvo (o ponto primário é o item da curadoria; aqui cobre links de listagem/LLM).
  if (!isPlausibleUrl(n)) {
    debug(`URL implausível ignorada: ${n}`);
    return false;
  }
  // Rejeita URLs malformadas: `%20` colado em nome de query param (concatenação quebrada do
  // LLM — ex.: "watch%20itemv=" no lugar de "watch?v=...&item=..."). Em URLs boas o %20 é
  // espaço no path ("my%20page") ou em VALOR de query ("q=hello%20world"), nunca antes de
  // "param=" — então exigir `=` após o token evita falso positivo com "learning%20items".
  if (/%20(?:item[a-z0-9_]*=|utm[a-z0-9_]*=|v=|id=|ref=|src=)/i.test(n)) {
    debug(`URL provavelmente quebrada ignorada: ${n}`);
    return false;
  }
  // discoveredDate: a data do PAR na listagem (roundup -> a data da ISSUE). Herdada pelo job
  // e usada no piso --since + na curadoria — P1 da captura 2026-08-14.
  return stmts.enqueue.run(n, kind, fromUrl || null, sourceId || null, depth, discoveredDate || null).changes > 0;
}

export function upsertSource(seed) {
  const url = typeof seed === 'string' ? seed : seed.url;
  const base = normalizeUrl(url);
  const name = (typeof seed === 'object' && seed.name) || hostOf(base);
  const type = (typeof seed === 'object' && seed.type) || 'listing';
  const maxIndexPages =
    typeof seed === 'object' && seed.maxIndexPages != null ? Number(seed.maxIndexPages) : null;
  // Linha ÓRFÃ do restore (fonte recriada só pelo NOME, base_url NULL): COMPLETA em vez de
  // deixar o upsert criar uma linha GÊMEA. Sem isto os artigos legados da fonte ficavam numa
  // linha e os novos em outra (fonte dividida — contagens, cursor e purge passam a mentir).
  const orphan = stmts.getSourceByName.get(name);
  if (orphan && !orphan.base_url && !stmts.getSourceByBaseUrl.get(base)) {
    stmts.fillSourceBaseUrl.run({ id: orphan.id, base_url: base });
  }
  return stmts.upsertSource.get({ name, base_url: base, type, max_index_pages: maxIndexPages });
}

/** Filtra/normaliza links EXTERNOS (outro host) e únicos — base do roundup. */
function externalLinks(links, pageUrl) {
  const host = hostOf(pageUrl);
  const out = new Map();
  for (const l of links || []) {
    const abs = normalizeUrl(l.url, pageUrl);
    if (!abs || !/^https?:/i.test(abs)) continue;
    const h = hostOf(abs);
    if (!h || h === host) continue; // ignora links internos da própria newsletter
    if (!out.has(abs)) out.set(abs, { url: abs, title: (l.title || '').trim() });
  }
  return [...out.values()];
}

/**
 * Links curados de uma issue/roundup: primeiro via corpo do Readability (geral, sem LLM e já
 * sem sponsor/nav); se vier pouco, cai p/ extração via LLM. Retorna links externos únicos.
 */
async function roundupLinks(html, pageUrl) {
  const capped = capHtml(html);
  const { links } = await readableLinksAsync(capped, pageUrl); // JSDOM no pool de workers
  let ext = externalLinks(links, pageUrl);
  debug(`roundup ${pageUrl}: ${ext.length} links externos via Readability`);
  if (ext.length >= ROUNDUP_MIN_LINKS) return ext;

  if (HAS_LLM) {
    try {
      const llm = await extractRoundupLinks(await cpuParse(() => pruneForLLM(capped)), pageUrl);
      const ext2 = externalLinks(llm, pageUrl);
      debug(`roundup ${pageUrl}: ${ext2.length} links externos via LLM (fallback)`);
      if (ext2.length > ext.length) ext = ext2;
    } catch (e) {
      // Orçamento: se o Readability já achou ALGO, degrada e segue com isso; sem nada,
      // rethrow p/ o job voltar a pending (retomável) em vez de virar `done` vazio.
      if (e?.code === 'BUDGET_EXCEEDED' && !ext.length) throw e;
      warn(`extractRoundupLinks falhou (${pageUrl}): ${e.message}`);
    }
  }
  return ext;
}

async function ensureAllowed(url, opts = {}) {
  if (opts.aggressive) return true; // modo agressivo: ignora robots.txt explicitamente
  if (!RESPECT_ROBOTS) return true;
  const { allowed } = await checkRobots(url);
  if (!allowed) warn(`robots.txt bloqueia ${url} (use --aggressive ou CRAWLER_RESPECT_ROBOTS=false para ignorar)`);
  return allowed;
}

export async function processJob(job, opts = {}) {
  const source = job.source_id ? stmts.getSourceById.get(job.source_id) : null;
  debug(`job ${job.kind} d=${job.depth ?? 0} ${job.url}`);
  if (job.kind === 'article') return processArticle(job, source, opts);
  if (job.kind === 'roundup') return processRoundup(job, source, opts);
  return processListing(job, source, opts); // listing (default)
}

// ---------------- LISTING ----------------
async function processListing(job, source, opts) {
  const url = job.url;
  const depth = job.depth ?? 0;
  // `index` => os filhos são roundups (issues); senão => os filhos são artigos (default).
  const isIndex = source?.type === 'index';
  const childKind = isIndex ? 'roundup' : 'article';
  // Fontes index: sem limite artificial de páginas. O isUrlKnown (parada determinística
  // por URL já capturada) é o freio principal — o crawler anda até encontrar uma página
  // onde todos os links já existem em articles/pages/frontier/issue_url. As paradas por
  // data (below>0) e incremental (added===0) são as redes de segurança.
  const maxPages = isIndex
    ? source?.max_index_pages ?? opts.maxPages ?? Infinity
    : opts.maxPages ?? Infinity;

  // Atalho Substack: usa API JSON pública e pula HTML/LLM. Detecta domínio próprio (probe) e
  // passa o piso p/ parar de paginar cedo no backfill incremental.
  if (await isSubstack(url)) {
    try {
      const posts = await substackArchive(url, { sinceDate: opts.sinceDate ?? null });
      if (posts.length) {
        let n = 0;
        let below = 0;
        for (const p of posts) {
          const d = parseDate(p.published_at);
          if (d) dateSeen(source?.id, d); // alimenta o % rumo ao --since
          if (opts.sinceDate && d && d < opts.sinceDate) {
            below++; // piso: pula posts mais antigos
            continue;
          }
          // 6º parâmetro: discovered_date = p.published_at do payload (âncora do roundup —
          // mesma herança autoritativa listagem->issue que os links pareados ganham).
          if (enqueue(p.url, childKind, url, source?.id, depth + 1, p.published_at)) n++;
        }
        if (opts.sinceDate && below > 0) floorHit(source?.id); // arquivo já passou do alvo
        log(`substack: ${posts.length} posts (${n} novos) de ${hostOf(url)}`);
        return;
      }
    } catch (e) {
      warn(`atalho substack falhou: ${e.message}`);
    }
  }

  // Atalho The Rundown: o DOM de /articles só expõe os 8 artigos mais recentes (a paginação
  // "1..167" é client-side, alimentada por UMA request ao índice JSON) — em modo agressivo
  // (default) o atalho substitui o HTML por 1 GET /api/articles-index com o arquivo inteiro
  // (~1.329 itens datados). robots.txt DISALLOWA /api/, então em modo educado cai no HTML
  // normal (`opts.aggressive !== false` é a ÚNICA diferença frente ao bloco do Substack).
  if (opts.aggressive !== false && (await isRundown(url))) {
    try {
      const posts = await rundownArchive(url, { sinceDate: opts.sinceDate ?? null });
      if (posts.length) {
        let n = 0;
        let below = 0;
        for (const p of posts) {
          const d = parseDate(p.published_at);
          if (d) dateSeen(source?.id, d); // alimenta o % rumo ao --since
          if (opts.sinceDate && d && d < opts.sinceDate) {
            below++; // piso: pula artigos mais antigos
            continue;
          }
          // 6º parâmetro: discovered_date = p.published_at do payload (mesma herança
          // autoritativa listagem->item que os links pareados e o atalho Substack ganham).
          if (enqueue(p.url, childKind, url, source?.id, depth + 1, p.published_at)) n++;
        }
        if (opts.sinceDate && below > 0) floorHit(source?.id); // arquivo já passou do alvo
        log(`rundown: ${posts.length} artigos (${n} novos) de ${hostOf(url)}`);
        return;
      }
    } catch (e) {
      warn(`atalho therundown falhou: ${e.message}`);
    }
  }

  if (!(await ensureAllowed(url, opts))) return;

  // sinceDate habilita a parada por DATA do scroll infinito dentro do render (perfil listing).
  const fetched = await fetchSmart(url, {
    profile: 'listing', aggressive: opts.aggressive, sinceDate: opts.sinceDate ?? null,
  });
  const html = fetched.html;
  const sig = domainSig(url, 'listing');
  let sel = getCachedSelector(sig);

  // Self-healing: se o seletor cacheado não valida mais, descarta e re-deriva.
  if (sel?.link_selector) {
    const v = validateLinkSelector(html, sel.link_selector, sel.link_attribute, url);
    if (!v.ok) {
      log(`seletor cacheado falhou (${v.count} links) p/ ${sig} -> re-derivando`);
      sel = null;
    }
  }

  // Deriva com o Pro (xhigh) se necessário.
  if (!sel?.link_selector && HAS_LLM) {
    try {
      const cand = await deriveLinkSelector(await cpuParse(() => pruneForLLM(capHtml(html))));
      const v = validateLinkSelector(html, cand.selector, cand.attribute, url);
      if (v.ok) {
        sel = putSelector(sig, {
          link_selector: cand.selector,
          link_attribute: cand.attribute,
          model_used: stageModel('linkSelector').model,
          confidence: cand.confidence,
        });
        log(`seletor derivado p/ ${sig}: "${cand.selector}" (${v.count} links)`);
      } else {
        warn(`seletor do Pro inválido (${v.count} links) — fallback Flash item-a-item`);
      }
    } catch (e) {
      // Orçamento: o fallback item-a-item também é LLM — rethrow p/ o job voltar a pending.
      if (e?.code === 'BUDGET_EXCEEDED') throw e;
      warn(`deriveLinkSelector falhou: ${e.message}`);
    }
  }

  if (sel?.link_selector) {
    await crawlArchive(url, source, sel, html, {
      childKind, baseDepth: depth, maxPages, sinceDate: opts.sinceDate, aggressive: opts.aggressive,
      sig, runId: opts.runId ?? null, firstHarvest: fetched.harvest,
    });
    return;
  }

  // Fallback item-a-item (Flash) quando não há seletor confiável.
  if (HAS_LLM) {
    const links = await extractLinksItemByItem(await cpuParse(() => pruneForLLM(capHtml(html))));
    mergeScrollHarvest(links, fetched.harvest, url, source?.id);
    // Mesma parada determinística do crawlArchive: todos os links já capturados => nada a
    // re-enfileirar (a frontier limpa não deve re-coletar o arquivo inteiro).
    let knownCount = 0;
    for (const l of links) {
      const abs = normalizeUrl(l.url, url);
      if (abs && stmts.isUrlKnown.get(abs, abs, abs, abs)) knownCount++;
    }
    if (links.length > 0 && knownCount === links.length) {
      log(`paginação: todos os ${links.length} links já conhecidos (articles/pages/frontier), parando`);
      return;
    }
    if (knownCount > 0 && knownCount >= links.length * 0.5) {
      log(`paginação: ${knownCount}/${links.length} links já conhecidos — território conhecido`);
    }
    let n = 0;
    for (const l of links) {
      const d = l.date ? parseDate(l.date) : null;
      if (d) dateSeen(source?.id, d);
      if (opts.sinceDate && d && d < opts.sinceDate) continue; // piso vale p/ itens colhidos
      if (enqueue(l.url, childKind, url, source?.id, depth + 1, l.date)) n++;
    }
    log(`fallback Flash: ${n} links (${childKind}) enfileirados de ${url}`);
  } else {
    warn(`sem ${providerInfo().keyVar} e sem seletor cacheado — não há como descobrir links em ${url}`);
  }
}

/**
 * Funde a colheita do scroll (links vistos DURANTE a rolagem) na lista extraída do HTML final —
 * um feed virtualizado descarta itens antigos do DOM e o HTML final não os tem. Critério
 * conservador p/ não enfileirar nav/rodapé: mesmo host da listagem E data pareada no próprio
 * DOM (`<time datetime>` no container do item). Muta `items` ({url, date?}) e retorna o nº fundido.
 */
function mergeScrollHarvest(items, harvest, pageUrl, _sourceId) {
  if (!harvest?.length) return 0;
  const known = new Set(items.map((it) => normalizeUrl(it.url, pageUrl)).filter(Boolean));
  const pageHost = hostOf(pageUrl);
  let merged = 0;
  for (const it of harvest) {
    const abs = normalizeUrl(it.href, pageUrl);
    if (!abs || known.has(abs) || hostOf(abs) !== pageHost) continue;
    if (!parseDate(it.dt)) continue;
    known.add(abs);
    items.push({ url: abs, date: it.dt });
    merged++;
  }
  if (merged) log(`scroll: +${merged} item(ns) colhido(s) fora do HTML final em ${pageUrl.slice(0, 80)}`);
  return merged;
}

/** Pagina do arquivo até parar: página vazia, hash repetido, ou sem "próximo". */
async function crawlArchive(startUrl, source, sel, firstHtml, ctx) {
  const {
    childKind = 'article', baseDepth = 0, maxPages = Infinity, sinceDate = null,
    aggressive = false, sig = null, runId = null, firstHarvest = undefined,
  } = ctx || {};
  const seenHashes = new Set();
  let pageUrl = startUrl;
  let html = firstHtml;
  let harvest = firstHarvest;
  let depth = 0;

  while (pageUrl && depth < maxPages) {
    if (html == null) {
      const fr = await fetchSmart(pageUrl, { profile: 'listing', aggressive, sinceDate });
      html = fr.html;
      harvest = fr.harvest;
    }

    const h = sha256(html);
    if (seenHashes.has(h)) {
      log(`paginação: conteúdo repetido, parando em ${pageUrl}`);
      break;
    }
    seenHashes.add(h);

    const v = validateLinkSelector(html, sel.link_selector, sel.link_attribute, pageUrl);
    if (!v.ok || v.urls.length === 0) {
      log(`paginação: sem links em ${pageUrl}, parando`);
      break;
    }

    // Com --since, pareia cada link à sua data (spec de data por IA cacheado -> <time> ->
    // fallbacks) p/ aplicar o piso já aqui e PARAR a paginação ao ver o 1º item abaixo do
    // piso (a lista do arquivo é decrescente).
    const dateSpec = sel?.date_selector || sel?.date_regex
      ? { date_selector: sel.date_selector, date_attribute: sel.date_attribute, date_regex: sel.date_regex }
      : null;
    let dated = sinceDate
      ? applyLinkSelectorWithDates(html, sel.link_selector, sel.link_attribute, pageUrl, dateSpec)
      : v.urls.map((u) => ({ url: u, date: null }));

    // Seletor de DATA por IA, lendo a página REAL: se o piso está ativo e nem o spec cacheado
    // nem os fallbacks genéricos dataram os itens, o Flash deriva um seletor CSS+regex
    // específico deste template de weekly; só cacheia se validar contra a própria página.
    if (sinceDate && HAS_LLM && dated.length >= 3 && !dated.some((it) => parseDate(it.date))) {
      try {
        const cand = await deriveDateSelector(await cpuParse(() => pruneForLLM(capHtml(html))), pageUrl);
        const spec = {
          date_selector: cand.date_selector || null,
          date_attribute: cand.date_attribute || null,
          date_regex: cand.date_regex || null,
        };
        if (spec.date_selector || spec.date_regex) {
          const trial = applyLinkSelectorWithDates(html, sel.link_selector, sel.link_attribute, pageUrl, spec);
          const good = trial.filter((it) => parseDate(it.date)).length;
          if (good >= Math.max(3, Math.ceil(trial.length * 0.5))) {
            const tsig = sig || domainSig(pageUrl, 'listing');
            sel = putSelector(tsig, spec);
            dated = trial;
            log(`date selector derivado p/ ${tsig}: css=${spec.date_selector || '—'} regex=${spec.date_regex || '—'} (${good}/${trial.length} itens datados)`);
            logEvent({
              runId, sourceId: source?.id ?? null, url: pageUrl,
              stage: 'dateSelector', status: 'ok', detail: { ...spec, dated: good, total: trial.length },
            });
          } else {
            warn(`date selector do Flash não validou (${good}/${trial.length} datados) — seguindo sem datas`);
            logEvent({
              runId, sourceId: source?.id ?? null, url: pageUrl,
              stage: 'dateSelector', status: 'invalid', detail: { ...spec, dated: good, total: trial.length },
            });
          }
        }
      } catch (e) {
        if (e?.code === 'BUDGET_EXCEEDED') throw e;
        warn(`deriveDateSelector falhou: ${e.message}`);
      }
    }
    // Itens que só existiram DURANTE o scroll (feed virtualizado) entram no mesmo fluxo de
    // piso/enfileiramento; a colheita é da página corrente (a próxima traz a sua).
    mergeScrollHarvest(dated, harvest, pageUrl, source?.id);
    harvest = undefined;

    // Parada determinística (zero LLM) por conteúdo já capturado: se TODOS os links desta
    // página já existem em articles/pages/frontier done, o resto do arquivo é território
    // conhecido — para ANTES de enfileirar. O sinal added===0 não basta: se a frontier foi
    // limpa, todo link volta a ser "novo" e o arquivo inteiro seria re-coletado.
    let knownCount = 0;
    for (const it of dated) {
      if (stmts.isUrlKnown.get(it.url, it.url, it.url, it.url)) knownCount++;
    }
    if (knownCount === dated.length) {
      log(`paginação: todos os ${dated.length} links já conhecidos (articles/pages/frontier), parando`);
      break;
    }
    if (knownCount > 0 && knownCount >= dated.length * 0.5) {
      log(`paginação: ${knownCount}/${dated.length} links já conhecidos — território conhecido`);
    }

    let added = 0;
    let below = 0;
    for (const it of dated) {
      const d = it.date ? parseDate(it.date) : null;
      if (d) dateSeen(source?.id, d); // % rumo ao --since: a data mais antiga vista conta
      if (sinceDate && d && d < sinceDate) {
        below++; // mais antigo que o piso: não enfileira
        continue;
      }
      if (enqueue(it.url, childKind, pageUrl, source?.id, baseDepth + 1, it.date)) added++;
    }
    stmts.upsertPage.run({
      source_id: source?.id ?? null,
      url: normalizeUrl(pageUrl),
      html_hash: h,
      status: 'done',
      pagination_depth: depth,
    });
    log(
      `arquivo p${depth}: ${dated.length} links ${childKind} (${added} novos` +
        `${sinceDate ? `, ${below} < --since` : ''}) em ${pageUrl}`,
    );
    logEvent({
      runId, sourceId: source?.id ?? null, url: pageUrl,
      stage: 'archive', status: 'ok',
      detail: { page: depth, links: dated.length, novos: added, abaixoDoPiso: below, childKind },
    });

    if (sinceDate && below > 0) {
      log(`--since: piso atingido, parando paginação em ${pageUrl}`);
      floorHit(source?.id); // esta fonte chegou à data-alvo: progresso = 100%
      break;
    }
    // Re-crawl incremental: página sem nenhum link novo => chegamos ao território já conhecido.
    // O arquivo é decrescente (mesma premissa do piso --since acima), logo tudo adiante é conhecido.
    if (added === 0) {
      log(`paginação: 0 links novos em ${pageUrl}, parando (incremental)`);
      break;
    }
    if (depth + 1 >= maxPages) break; // não vamos paginar -> evita findNextPage (pode custar 1 LLM)
    let next = null;
    try {
      next = await findNextPage(html, pageUrl, sel);
    } catch (e) {
      if (e?.code !== 'BUDGET_EXCEEDED') throw e;
      // Orçamento: o que já foi enfileirado nas páginas anteriores fica; só a paginação para.
      log(`paginação: orçamento atingido — encerrando o walk do arquivo em ${pageUrl}`);
      break;
    }
    if (!next || normalizeUrl(next) === normalizeUrl(pageUrl)) {
      log(`paginação: sem próxima página após ${pageUrl}`);
      break;
    }
    pageUrl = next;
    html = null; // força fetch da próxima
    depth++;
  }
}

/** Acha a próxima página: cache -> rel=next -> ?page=N -> LLM (Flash, cacheia o seletor). */
async function findNextPage(html, baseUrl, sel) {
  if (sel?.next_selector) {
    const urls = applyLinkSelector(html, sel.next_selector, 'href', baseUrl);
    if (urls.length) return urls[0];
  }

  const $ = cheerio.load(html);
  const relNext = $('a[rel="next"]').attr('href');
  if (relNext) return normalizeUrl(relNext, baseUrl);

  const cur = new URL(baseUrl);
  const pageParam = cur.searchParams.get('page');
  if (pageParam && /^\d+$/.test(pageParam)) {
    cur.searchParams.set('page', String(Number(pageParam) + 1));
    return cur.href;
  }

  if (HAS_LLM) {
    try {
      const out = await deriveNextLink(pruneForLLM(html), baseUrl);
      if (out.selector) putSelector(domainSig(baseUrl, 'listing'), { next_selector: out.selector });
      if (out.next_url) return normalizeUrl(out.next_url, baseUrl);
    } catch (e) {
      if (e?.code === 'BUDGET_EXCEEDED') throw e; // crawlArchive encerra a paginação com log
      warn(`deriveNextLink falhou: ${e.message}`);
    }
  }
  return null;
}

// ---------------- ROUNDUP (issue/edição: lista de links externos curados) ----------------
/**
 * Data da issue p/ o roundup: a do PAR da LISTAGEM (frontier.discovered_date, repassada pelo
 * enqueue) é a AUTORITATIVA — a listagem exibe a data real da issue (<span class="issue-date">);
 * sem ela, cai p/ a data extraída da própria página da issue (meta -> texto visível). Retorna
 * a string CRUA (p/ a curadoria gravar como published_at) + o Date parseado (p/ o piso --since).
 * Puro/testável.
 */
export function roundupIssueDate(job, pageDateRaw) {
  const jobDate = parseDate(job?.discovered_date);
  if (jobDate) return { raw: job.discovered_date, parsed: jobDate };
  const parsed = parseDate(pageDateRaw);
  return parsed ? { raw: pageDateRaw, parsed } : { raw: null, parsed: null };
}

async function processRoundup(job, source, opts = {}) {
  const url = job.url;
  const depth = job.depth ?? 0;
  const ev = { runId: opts.runId ?? null, sourceId: source?.id ?? null, url };
  if (!(await ensureAllowed(url, opts))) {
    logEvent({ ...ev, stage: 'roundup', status: 'skip', detail: { reason: 'robots' } });
    return;
  }

  const fetched = await fetchSmart(url, { profile: 'listing', aggressive: opts.aggressive, signal: opts.signal ?? null }); // roundup é lista: rola/clica como listagem
  const finalUrl = fetched.url || url;
  logEvent({ ...ev, stage: 'fetch', status: 'ok', detail: { rendered: fetched.rendered === true } });

  // Piso por data da ISSUE (backstop autoritativo p/ itens do índice sem data legível). Como
  // descartamos a issue ANTES de enfileirar artigos, todo artigo enfileirado é de issue no piso.
  // A data do PAR da LISTAGEM (frontier.discovered_date) é a fonte AUTORITATIVA — sem ela
  // (issue descoberta fora de uma listagem datada), cai p/ a data da própria página.
  const { raw: issueDateRaw, parsed: issueDate } = roundupIssueDate(job, extractPublishedDate(fetched.html));
  if (issueDate) dateSeen(source?.id, issueDate); // % rumo ao --since: a issue ancora a fonte
  if (opts.sinceDate && issueDate && issueDate < opts.sinceDate) {
    floorHit(source?.id); // já alcançamos issues anteriores à data-alvo
    log(`issue anterior a --since (${issueDate.toISOString().slice(0, 10)}) ignorada: ${url}`);
    logEvent({ ...ev, stage: 'roundup', status: 'skip', detail: { reason: 'below-since' } });
    return;
  }

  // Curadoria por IA (caminho principal): a issue vira ITENS estruturados cadastrados já aqui
  // (kind + blurb do agregador); o fetch de cada alvo vira enriquecimento. Ferramentas e
  // releases cuja informação só existe NO agregador deixam de se perder; patrocínio não entra.
  if (HAS_LLM && CURATE_ROUNDUPS) {
    try {
      const cur = await inStage('curadoria', () => curateRoundup({
        html: fetched.html, url: finalUrl, source, runId: opts.runId ?? null, depth,
        sinceDate: opts.sinceDate, issueDate: issueDateRaw, signal: opts.signal ?? null,
      }));
      if (cur?.belowFloor) {
        floorHit(source?.id); // a curadoria datou a issue abaixo do alvo
        log(`issue anterior a --since (${cur.issueDate}) ignorada pela curadoria: ${url}`);
        return;
      }
      if (cur) {
        const cd = parseDate(cur.issueDate);
        if (cd) dateSeen(source?.id, cd);
        bump('issues');
        if (cur.saved) bump('itensCurados', cur.saved);
        const kinds = Object.entries(cur.byKind).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ');
        const skipped = Object.entries(cur.skipped).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ');
        log(
          `roundup curado (${cur.sections} ${cur.sections === 1 ? 'seção' : 'seções'} em paralelo): ${cur.saved} itens novos ` +
            `(${kinds || '—'})${cur.recovered ? ` [${cur.recovered} do passe de cobertura]` : ''}` +
            `${cur.dup ? ` +${cur.dup} já conhecidos` : ''}` +
            `${skipped ? `, fora: ${skipped}` : ''} em ${url.slice(0, 80)}`,
        );
        emitRunEvent({ phase: 'curation', kind: 'issue-curated', level: 'success', source: source?.name, detail: `${cur.saved} itens` });
        // EDIÇÃO PERDIDA: a curadoria pode degenerar sem falhar — o modelo rotula itens REAIS com
        // um kind não-salvável (só news|tool|release entram; `other` é o balde do nav/social) e o
        // passe de cobertura, que os recuperaria, pode cair por JSON inválido. Medido no TWIR #681
        // (09/12/2026): 16 itens reais viraram `other` + cobertura inválida = itemsTotal 0. Antes,
        // o `return` daqui engolia a edição INTEIRA em silêncio e sem retomada (frontier `done` +
        // o ramo de frontier do isUrlKnown nunca a trazem de volta) — o site ficou 11 dias sem
        // nada novo do TWIR. Aqui a edição SEMPRE sobrevive: cai no fluxo determinístico de links
        // logo abaixo (Readability já sem nav/sponsor), que é o caminho anterior à curadoria.
        if (!curationLost(cur)) return;
        warn(
          `curadoria não registrou nenhum item em ${url} (${cur.skipped.other || 0} rótulo(s) "other") ` +
            '— caindo p/ extração de links p/ não perder a edição',
        );
        logEvent({ ...ev, stage: 'curate', status: 'lost', detail: { ...cur, issueDate: cur.issueDate } });
        emitRunEvent({
          phase: 'curation', kind: 'issue-lost', level: 'warn', source: source?.name,
          detail: `${cur.itemsTotal} itens, 0 salvos`,
        });
      }
      // Sem curadoria (cur == null: página sem corpo curável) OU curadoria que não registrou nada
      // (issue-lost acima): cai no fluxo determinístico de links abaixo — a edição nunca é engolida.
    } catch (e) {
      if (e?.code === 'BUDGET_EXCEEDED') throw e; // job volta a pending (retomável)
      warn(`curadoria falhou (${url}): ${e.message} — caindo p/ extração de links`);
      logEvent({ ...ev, stage: 'curate', status: 'fail', detail: { error: e.message } });
    }
  }

  const links = await roundupLinks(fetched.html, finalUrl);
  if (!links.length) {
    warn(`roundup sem links externos (nada enfileirado): ${url}`);
    logEvent({ ...ev, stage: 'roundup', status: 'skip', detail: { reason: 'no-links' } });
    return;
  }
  let n = 0;
  for (const l of links) if (enqueue(l.url, 'article', url, source?.id, depth + 1)) n++;
  log(`roundup: ${links.length} links externos (${n} novos) em ${url.slice(0, 80)}`);
  logEvent({ ...ev, stage: 'roundup', status: 'ok', detail: { links: links.length, novos: n, curated: false } });
  emitRunEvent({ phase: 'curation', kind: 'roundup-links', source: source?.name, detail: `${n} links` });
}

// ---------------- ARTICLE ----------------

/**
 * P5: conserto determinístico (sem LLM) de corpo terminando em botão de UI (release notes do
 * GitHub: "View changes on GitHub" fecha o corpo). O gatilho SAI sempre (stripTrailingTrigger);
 * o container da release entra SÓ se mais longo (fail-open — githubReleaseText). Compartilhado
 * pelo crawl e pelo `ncrawl reextract` (mantém os dois em sincronia).
 */
export async function githubTruncationFix(content, html, url) {
  if (!detectTruncatedEnd(content) || !isGithubUrl(url)) return { content, changed: false };
  const stripped = stripTrailingTrigger(content);
  const better = await cpuParse(() => githubReleaseText(capHtml(html)));
  const recovered = Boolean(better && better.length > stripped.length);
  const best = recovered ? better : stripped;
  return { content: best, changed: best !== content, recovered };
}

/**
 * Data que o enrich GRAVA no item curado: item de ISSUE (issue_url set) usa SÓ a data
 * cadastrada na curadoria (a âncora é a issue — na captura real, 13/15 artigos herdaram a
 * data do ALVO 08-05 em vez da issue 08-13); a data do alvo segue no trace (targetDate).
 * Item AVULSO (sem issue_url) mantém a data própria do alvo. Puro/testável.
 */
export function enrichAnchorDate(enriching, published) {
  return enriching?.issue_url
    ? (enriching.published_at || null)
    : (enriching?.published_at || published || null);
}

/** Item curado cujo alvo não rendeu corpo: o registro FICA com o blurb do agregador.
 *  Devolve `{ verifyUrl }` de propósito: a ficha entra no STREAMING pós-save da própria run
 *  (verify+resumo+classify). Sem isso ela só era alcançada pelo sweep pós-crawl — que é
 *  interrompível e não escopado — e o blurb virava dívida para a run seguinte (medido em
 *  docs/reprocesso-IA-audit-2026-09-11.md: ~400 pendentes migrando entre runs).
 *  Exportada p/ teste DB-backed (test/kept-blurb.stream.test.js). */
export function keepAggregatorVersion(row, ev, reason) {
  stmts.finishEnrich.run(row.id);
  bump('mantidosBlurb');
  logEvent({ ...ev, stage: 'enrich', status: 'kept-blurb', detail: { reason } });
  log(`item mantido com o blurb do agregador (${reason}): ${(row.title || row.url).slice(0, 70)}`);
  emitRunEvent({ phase: 'articles', kind: 'kept-blurb', level: 'warn', detail: reason });
  return { verifyUrl: row.url };
}

// isErrorPage (página de erro 404/500/parqueada) vive em parse-core.js — regra ÚNICA
// partilhada com o reextract e com scripts/repair-placeholder-text.mjs.
async function processArticle(job, source, opts) {
  const url = job.url;
  const depth = job.depth ?? 0;
  const ev = { runId: opts.runId ?? null, sourceId: source?.id ?? null, url };
  // Relógio de trabalho + abort do job (deadline.js): as fases fetch/render/parse contam no
  // orçamento; LLM e esperas de fila ficam de fora (têm limites próprios). Sem clock = sem corte.
  const clock = opts.clock ?? null;
  const signal = opts.signal ?? null;
  const onClock = (phase, fn) => (clock ? clock.run(phase, fn) : fn());

  // Item curado aguardando corpo (needs_enrich=1)? Senão, dedup normal por URL.
  const jobNorm = normalizeUrl(url) || url;
  const pre = stmts.getArticleFullByUrl.get(jobNorm);
  const enriching = pre && pre.needs_enrich ? pre : null;
  if (pre && !enriching) {
    log(`artigo já existe (url canônica) ignorado: ${url}`);
    return;
  }

  if (!(await ensureAllowed(url, opts))) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'robots');
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'robots' } });
    return;
  }

  let fetched;
  try {
    fetched = await fetchSmart(url, { profile: 'article', aggressive: opts.aggressive, clock, signal }); // sem load-more; scroll e deadline curtos
  } catch (e) {
    // Falha de fetch pode ser transitória: deixa o retry do job agir (needs_enrich continua 1;
    // esgotados os retries, o registro curado segue válido com o blurb e o inspect mostra o porquê).
    logEvent({ ...ev, stage: 'fetch', status: 'fail', detail: { error: e.message, enrich: Boolean(enriching) } });
    throw e;
  }
  // Alvo não-HTML (PDF/binário): o corpo NUNCA virá do alvo — não é falha transitória. Item
  // curado mantém o blurb do agregador (needs_enrich=0: não re-enfileira em run nenhuma);
  // avulso é ignorado como sem-conteúdo (frontier vira done, sem ruído de erro no feed).
  if (fetched.pdf) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'pdf-target');
    warn(`alvo não é HTML (PDF/binário), sem conteúdo: ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'pdf-target' } });
    return;
  }
  const html = fetched.html;
  const finalUrl = fetched.url || url;
  logEvent({ ...ev, stage: 'fetch', status: 'ok', detail: { rendered: fetched.rendered === true } });

  // Identidade canônica pós-redirect: dedup mesmo quando A->B (alias de redirect). Checa ANTES
  // de extrair — não cadastra 2x o mesmo link e economiza extração/LLM. (content_hash é backstop.)
  const canonicalUrl = normalizeUrl(finalUrl) || jobNorm;
  if (!enriching && stmts.getArticleByUrl.get(canonicalUrl)) {
    log(`artigo já existe (url canônica) ignorado: ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'dup-url', canonicalUrl } });
    return;
  }

  let title = null;
  let content = null;
  let published = null;
  let method = null;

  // 1) Readability (uma vez; reaproveitado p/ roundup-detection e p/ extração do corpo).
  // JSDOM roda no pool de workers (isolado do processo principal); null se crashou/timeout.
  const art = await onClock('parse', () => extractArticleAsync(capHtml(html), finalUrl));
  devTrace('parse', { url: finalUrl, method: 'readability', chars: art?.content?.length ?? 0, title: art?.title ?? null });

  // Roundup-detection: às vezes um "link" aponta p/ uma página que é uma COLEÇÃO de várias
  // notícias. NUNCA p/ item curado (o item é UM registro — um repo GitHub tem dezenas de links
  // e pouca prosa; dividir destruiria a ferramenta). Só dividimos quando a página é
  // PREDOMINANTEMENTE uma lista de links (pouca prosa) e o nº de links externos está numa
  // faixa "de roundup". Limitado por MAX_CRAWL_DEPTH p/ não recursar sem fim.
  if (!enriching && depth < MAX_CRAWL_DEPTH && art?.content) {
    const proseLen = art.textContent?.trim().length || 0;
    const ext = externalLinks(linksInHtml(art.content, finalUrl), finalUrl);
    const looksLikeCollection =
      ext.length >= ARTICLE_ROUNDUP_MIN_LINKS &&
      ext.length <= ARTICLE_ROUNDUP_MAX_LINKS &&
      proseLen < ROUNDUP_MAX_PROSE_CHARS;
    if (looksLikeCollection) {
      let n = 0;
      for (const l of ext) if (enqueue(l.url, 'article', url, source?.id, depth + 1)) n++;
      log(`artigo é roundup (${ext.length} links, ${proseLen} chars prosa) -> dividido em ${n}: ${url.slice(0, 60)}`);
      logEvent({ ...ev, stage: 'article', status: 'split', detail: { links: ext.length, proseLen, enfileirados: n } });
      emitRunEvent({ phase: 'articles', kind: 'split', source: source?.name, detail: `${ext.length} links` });
      return;
    }
  }

  if (art?.textContent && art.textContent.trim().length >= 400) {
    title = art.title;
    // P6a: quebras de linha entre blocos — o textContent do Readability cola parágrafos em
    // HTML minificado (casos TermDOM/DeepSeek/npx Helpers da captura 2026-08-14).
    content = htmlBlockText(art);
    published = art.publishedTime || null;
    method = 'readability';
  } else {
    // 2) Seletor de conteúdo (cacheado ou derivado uma vez via Pro).
    const sig = domainSig(url, 'article');
    let csel = getCachedSelector(sig);
    if (!csel?.content_selector && HAS_LLM) {
      try {
        const cand = await deriveContentSelector(await cpuParse(() => pruneForLLM(capHtml(html))), { signal });
        if (validateContentSelector(html, cand.content_selector).ok) {
          csel = putSelector(sig, {
            content_selector: cand.content_selector,
            model_used: stageModel('contentSelector').model,
            confidence: cand.confidence,
          });
          log(`content selector derivado p/ ${sig}: "${cand.content_selector}"`);
        }
      } catch (e) {
        // Orçamento: o próximo passo (extração via LLM) também seria negado — rethrow.
        if (e?.code === 'BUDGET_EXCEEDED') throw e;
        if (signal?.aborted) throw abortErrorOf(signal); // job abortado: não degrada, encerra
        warn(`deriveContentSelector falhou: ${e.message}`);
      }
    }
    if (csel?.content_selector) {
      const v = validateContentSelector(html, csel.content_selector);
      if (v.ok) {
        content = v.result.text;
        method = 'content-selector';
      }
    }
    // 3) Fallback final: extração direta via LLM (Flash).
    if (!content && HAS_LLM) {
      try {
        // Entrada em MARKDOWN (não HTML) p/ o LLM: sem tags p/ o modelo ecoar, mas preserva a
        // estrutura (títulos/listas) que ajuda a separar o corpo do boilerplate.
        const out = await extractArticleViaLLM(await cpuParse(() => htmlToMarkdown(pruneForLLM(capHtml(html)))), { signal });
        devTrace('parse', { url: finalUrl, method: 'llm', chars: out?.content?.length ?? 0, title: out?.title ?? null });
        title = out.title;
        content = out.content;
        published = out.published_at;
        method = 'llm';
      } catch (e) {
        // Orçamento: sem o fallback LLM não há conteúdo — rethrow p/ o artigo seguir pending.
        if (e?.code === 'BUDGET_EXCEEDED') throw e;
        if (signal?.aborted) throw abortErrorOf(signal); // job abortado: não degrada, encerra
        warn(`extractArticleViaLLM falhou: ${e.message}`);
      }
    }
    if (!title) title = fallbackTitle(html) || url;
  }

  if (isErrorPage(title, content)) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'error-page');
    warn(`página de erro ignorada: ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'error-page', title } });
    return;
  }

  if (!content || content.length < 50) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'thin-content');
    warn(`sem conteúdo extraível em ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'no-content' } });
    return;
  }

  // Descarta interstitials anti-bot (Cloudflare "Just a moment...", captcha) — vêm com 200 mas
  // não são artigo. Item curado mantém o blurb (a página de desafio nunca vira conteúdo).
  if (isBlockedPage(title, content)) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'blocked-page');
    warn(`página anti-bot/bloqueada ignorada (sem artigo real): ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'blocked-page' } });
    return;
  }

  // Página cujo corpo extraído é JSON puro (blob de dados/API que Readability, o seletor ou o
  // fallback LLM ecoaram como "conteúdo" — caso react-dropzone 20.0 da captura 2026-08-14):
  // não é artigo. Item curado mantém o blurb do agregador.
  if (looksLikeJson(content)) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'json-page');
    warn(`conteúdo JSON ignorado (página de dados, não artigo): ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'json-page' } });
    return;
  }

  // Recusa/meta-texto no lugar do corpo ("Não foi possível extrair o conteúdo porque o texto do
  // artigo não foi fornecido.", "…é uma mensagem de verificação de página web"): é a DESCULPA do
  // extrator sobre a tarefa, nunca conteúdo — guardada como `content`, virava "artigo" (medido
  // 2026-10-15: 252 fichas com desculpas em content/title_pt/summary_pt). Item curado mantém o
  // blurb; alvo avulso é descartado. REGRA ÚNICA: isRefusalText (src/util.js).
  if (isRefusalText(content)) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'refusal-text');
    warn(`meta-texto de recusa ignorado (sem artigo real): ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'refusal-text' } });
    return;
  }

  // Piso por data do ARTIGO: descarta artigo AVULSO com data própria anterior ao piso. Item
  // curado NÃO é censurado pelo piso — ele pertence à issue (em range); a âncora temporal do
  // registro é a data da issue, e a data própria do alvo fica no trace.
  if (opts.sinceDate && !enriching) {
    const d = parseDate(published);
    if (d && d < opts.sinceDate) {
      dateSeen(source?.id, d);
      floorHit(source?.id); // a fonte já entrega artigos anteriores ao alvo
      log(`artigo anterior a --since (${published}) ignorado: ${url}`);
      logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'below-since', published } });
      return;
    }
  }

  // Limpeza por IA antes de salvar (Flash): o modelo devolve SPANS de sujeira (verbatim) e a
  // remoção é local (applyJunkSpans) — saída pequena (rápida) e sem risco de reescrita; a
  // guarda anti over-deletion mantém o original quando a remoção fica implausível.
  let cleaned = 0;
  if (HAS_LLM && CLEAN_BEFORE_SAVE) {
    const head = content.slice(0, CLEAN_MAX_CHARS);
    const tail = content.length > CLEAN_MAX_CHARS ? content.slice(CLEAN_MAX_CHARS) : '';
    try {
      const out = await inStage('limpeza', () =>
        cleanArticleContent({ title: title || enriching?.title, content: head }, { signal }));
      cleaned = 1;
      const res = applyJunkSpans(head, out.junk_spans);
      if (res.rejected) {
        logEvent({ ...ev, stage: 'clean', status: 'reject', detail: { reason: res.reason, spans: out.junk_spans.length } });
        warn(`limpeza IA rejeitada (${res.reason}) — mantendo original: ${url.slice(0, 60)}`);
      } else if (res.applied > 0) {
        content = res.text + tail;
        logEvent({
          ...ev, stage: 'clean', status: 'ok',
          detail: { spans: res.applied, ignorados: res.notFound, removidos: res.removed, truncado: Boolean(tail) },
        });
      } else {
        logEvent({ ...ev, stage: 'clean', status: 'ok', detail: { jaLimpo: true, ignorados: res.notFound } });
      }
      if (!enriching && out.title) title = out.title;
      if (!published && out.published_at) published = out.published_at;
    } catch (e) {
      if (e?.code === 'BUDGET_EXCEEDED') throw e;
      if (signal?.aborted) throw abortErrorOf(signal); // job abortado: não salva parcial aqui
      warn(`limpeza IA falhou (${url}): ${e.message} — salvando original`);
      logEvent({ ...ev, stage: 'clean', status: 'fail', detail: { error: e.message } });
      // P6b: sem o clean por IA, remove a moldura de página DETERMINÍSTICA (byline/menu/CTA/
      // rodapé no começo/fim — caso meiert.com da captura) antes de salvar o original cru.
      content = ensurePlainText(prunePageFrame(content));
    }
  }

  // P5: corpo terminando em botão de UI (release notes do GitHub: "View changes on GitHub"
  // fecha o corpo da release) — 2º passe determinístico: remove o gatilho do fim e re-extrai
  // o container da release (só entra se mais longo). Sem custo de LLM.
  if (method === 'readability' && isGithubUrl(finalUrl)) {
    const fix = await githubTruncationFix(content, html, finalUrl);
    if (fix.changed) {
      content = fix.content;
      logEvent({
        ...ev, stage: 'extract', status: fix.recovered ? 'truncated-recovered' : 'truncated-stripped',
        detail: { chars: content.length },
      });
    }
  }

  // Fallback de data p/ item AVULSO: alvo sem data própria? Herda da issue (outro artigo da
  // MESMA issue_url já tem data — a issue é a âncora temporal; sem isso, enriquecidos de
  // páginas sem data ficam com published_at NULL e somem das superfícies ordenadas por data).
  // Item de ISSUE NÃO passa por aqui: a data dele é a cadastrada na curadoria (enrichAnchorDate)
  // — a do alvo jamais vira a data do item (P1 da captura 2026-08-14).
  if (!published && !enriching?.issue_url) {
    const issueUrl = enriching?.issue_url || job.discovered_from;
    if (issueUrl) {
      const siblingDate = stmts.getIssueDate.get(issueUrl);
      if (siblingDate?.published_at) published = siblingDate.published_at;
    }
  }

  // Guarda de texto puro no armazenamento (anti "HTML cru" na UI): o caminho Readability já é
  // texto garantido; o seletor e o fallback LLM podem trazer marcação — normaliza SÓ esses.
  content = method === 'readability' ? content : ensurePlainText(content);

  // Trava de data futura: vale p/ os DOIS caminhos de escrita abaixo (insert e enrich) e p/ o
  // dateSeen do progresso, que leem `published` daqui.
  published = clampFutureDate(published);

  // Piso pós-hoc (rede do Achado 2 — captura 2026-08-14): o filtro por data no processListing só
  // barra itens DATADOS na própria listagem; item com d===null enfileira, e a data dele só é
  // RESOLVIDA aqui (clean LLM publicado/fallback sibling) — o guard cedo (acima) já passou com
  // null. Data final < --since => descarta agora, antes do insert. Item curado de issue PERMANECE
  // imune: a âncora temporal é a data da issue (comentário do guard cedo).
  if (opts.sinceDate && !enriching) {
    const d = parseDate(published);
    if (d && d < opts.sinceDate) {
      dateSeen(source?.id, d);
      floorHit(source?.id); // a fonte entrega artigos anteriores ao alvo (mesmo sinal do guard cedo)
      log(`artigo anterior a --since detectado pós-limpeza (${published}) ignorado: ${url}`);
      logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'below-since', published, posthoc: true } });
      return;
    }
  }

  const contentHash = sha256(content);
  const dupHash = stmts.getArticleByHash.get(contentHash);
  if (dupHash && (!enriching || dupHash.id !== enriching.id)) {
    if (enriching) return keepAggregatorVersion(enriching, ev, 'dup-content');
    log(`artigo duplicado (hash) ignorado: ${url}`);
    logEvent({ ...ev, stage: 'article', status: 'skip', detail: { reason: 'dup-hash' } });
    return;
  }

  if (enriching) {
    // Título curado é autoritativo (o agregador nomeia melhor: "Node-GTK 4.0" e não
    // "The GTK Project - …"). Data: só a âncora da issue (enrichAnchorDate) — a data do
    // alvo jamais vira a data do item de issue (P1 da captura 2026-08-14); ela segue no
    // trace via targetDate do evento.
    const anchorDate = enrichAnchorDate(enriching, published);
    stmts.enrichArticle.run({
      id: enriching.id,
      // Carimba a run CORRENTE: o item entra no delta da busca e no sweep escopado desta run
      // (sem isso, uma ficha enriquecida hoje mas criada na run N ficava invisível aos dois).
      run_id: opts.runId ?? null,
      title: enriching.title || title || canonicalUrl,
      content,
      content_hash: contentHash,
      published_at: anchorDate,
      content_source: 'target',
      cleaned,
    });
    logEvent({
      ...ev, stage: 'enrich', status: 'ok',
      detail: { method, chars: content.length, cleaned: Boolean(cleaned), targetDate: published || null },
    });
    bump('enriquecidos');
    dateSeen(source?.id, parseDate(anchorDate));
    log(`item enriquecido [${enriching.kind || 'news'}]: ${(enriching.title || canonicalUrl).slice(0, 70)}`);
    emitRunEvent({ phase: 'articles', kind: 'saved', channel: 'ticker', source: source?.name, detail: (enriching.title || canonicalUrl).slice(0, 80) });
    return { verifyUrl: enriching.url }; // streaming verify: verifica esta ficha já
  }

  stmts.insertArticle.run({
    source_id: source?.id ?? null,
    url: canonicalUrl,
    title: title || canonicalUrl,
    content,
    content_hash: contentHash,
    published_at: published || null,
    run_id: opts.runId ?? null,
    kind: null,
    issue_url: job.discovered_from || null,
    section: null,
    blurb: null,
    content_source: 'target',
    cleaned,
    needs_enrich: 0,
  });
  logEvent({ ...ev, stage: 'save', status: 'ok', detail: { method, chars: content.length, cleaned: Boolean(cleaned) } });
  bump('salvos');
  dateSeen(source?.id, parseDate(published));
  log(`artigo salvo: ${(title || canonicalUrl).slice(0, 80)}`);
  emitRunEvent({ phase: 'articles', kind: 'saved', channel: 'ticker', source: source?.name, detail: (title || canonicalUrl).slice(0, 80) });
  return { verifyUrl: canonicalUrl }; // streaming verify: verifica esta ficha já
}
