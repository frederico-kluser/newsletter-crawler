import { AnimatePresence } from 'motion/react';
import { useEffect, useRef } from 'react';
import ArticleCard from './ArticleCard.jsx';
import { useStrings } from '../i18n.jsx';

/**
 * Grid com render incremental + as duas coreografias:
 * - 1ª carga: entrada em STAGGER (delay por índice, cap em 12 — além do fold entra junto);
 * - troca de filtros: AnimatePresence popLayout + layout nos cards → sobreviventes deslizam
 *   (FLIP/transform), removidos saem em fade/scale, novos entram sem delay.
 */
export default function ArticleGrid({
  items,
  toolTypes,
  onOpen,
  visible,
  relationById = null,
  freshIds = null,
  favorites = null,
  onToggleFavorite = null,
}) {
  const STR = useStrings();
  // `visible` é o objeto do useVisibleCount (browse) OU um inteiro (modo IA: tudo visível).
  const paging = typeof visible === 'object' && visible !== null ? visible : null;
  const count = paging ? paging.count : items.length;
  const hasMore = paging ? paging.hasMore : false;
  const sentinelRef = paging ? paging.sentinelRef : null;
  const loadMore = paging ? paging.loadMore : () => {};
  const firstLoad = useRef(true);
  useEffect(() => {
    firstLoad.current = false;
  }, []);

  const shown = items.slice(0, count);
  return (
    <>
      <div className="grid">
        <AnimatePresence mode="popLayout">
          {shown.map((a, i) => (
            <ArticleCard
              key={a.id}
              article={a}
              toolTypes={toolTypes}
              onOpen={onOpen}
              relation={relationById ? relationById.get(a.id) || null : null}
              isNew={Boolean(freshIds && freshIds.has(a.id))}
              favorite={favorites ? favorites.has(a.id) : false}
              onToggleFavorite={onToggleFavorite}
              entryDelay={firstLoad.current && i < 24 ? Math.min(i, 12) * 0.045 : 0}
            />
          ))}
        </AnimatePresence>
      </div>
      {hasMore && (
        <div className="grid-more">
          <div ref={sentinelRef} className="grid-sentinel" aria-hidden="true" />
          <button type="button" className="btn" onClick={loadMore}>
            {STR.loadMore}
          </button>
        </div>
      )}
    </>
  );
}
