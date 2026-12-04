import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NEW_WINDOW_DAYS,
  computeFreshness,
  dayIso,
  dayNumber,
} from '../src/lib/freshness.js';

const art = (id, date_iso) => ({ id, date_iso });

test('dayNumber/dayIso: aritmética UTC estável (sem deslocar o dia em fuso negativo)', () => {
  assert.equal(dayIso(dayNumber('2026-12-02')), '2026-12-02');
  assert.equal(dayIso(dayNumber('2026-12-02T23:30:00-03:00')), '2026-12-02');
  assert.equal(dayNumber('2026-03-01') - dayNumber('2026-02-28'), 1);
  assert.equal(dayNumber('2026-12-31') + 1, dayNumber('2027-01-01'));
});

test('dayNumber: lixo/data inválida → null (nunca vira destaque por acidente)', () => {
  for (const v of [null, undefined, '', 'ontem', '2026-13-01', '2026-00-10', '2026-12-32', 42]) {
    assert.equal(dayNumber(v), null, `${String(v)} deveria ser null`);
  }
});

test('janela de 48 h: a data mais nova + a véspera ganham NOVO', () => {
  const f = computeFreshness(
    [art(1, '2026-12-01'), art(2, '2026-12-02'), art(3, '2026-11-30'), art(4, '2022-10-06')],
    { generatedAt: '2026-12-03T08:11:08.675Z' },
  );
  assert.equal(f.anchor, '2026-12-02');
  assert.equal(f.cutoff, '2026-12-01');
  assert.deepEqual([...f.ids].sort((a, b) => a - b), [1, 2]);
  assert.equal(f.isEmpty, false);
  assert.equal(NEW_WINDOW_DAYS, 1);
});

test('buraco no calendário: só a data mais nova entra (não completa "2 datas")', () => {
  const f = computeFreshness([art(1, '2026-11-20'), art(2, '2026-12-02')], {
    generatedAt: '2026-12-03T08:11:08.675Z',
  });
  assert.deepEqual([...f.ids], [2]);
});

test('data absurda no futuro não puxa a âncora', () => {
  const f = computeFreshness([art(1, '2026-12-02'), art(2, '2099-01-01')], {
    generatedAt: '2026-12-03T08:11:08.675Z',
  });
  assert.equal(f.anchor, '2026-12-02');
  assert.deepEqual([...f.ids], [1]);
});

test('sem meta (meta=null) usa a própria base como âncora', () => {
  const f = computeFreshness([art(1, '2026-12-02'), art(2, '2026-12-01')], null);
  assert.equal(f.anchor, '2026-12-02');
  assert.deepEqual([...f.ids].sort((a, b) => a - b), [1, 2]);
});

test('acervo vazio/nulo → nenhum id (fail-open: nada quebra, nada se destaca)', () => {
  for (const input of [null, undefined, [], [art(1, null)], [art(2, 'lixo')]]) {
    const f = computeFreshness(input, { generatedAt: '2026-12-03T08:11:08.675Z' });
    assert.equal(f.ids.size, 0);
    assert.equal(f.anchor, null);
    assert.equal(f.isEmpty, true);
  }
});

test('não muta os artigos', () => {
  const list = [art(1, '2026-12-02')];
  const frozen = JSON.stringify(list);
  computeFreshness(list, null);
  assert.equal(JSON.stringify(list), frozen);
});

