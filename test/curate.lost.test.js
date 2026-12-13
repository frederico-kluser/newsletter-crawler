// Curadoria que ATRAVESSA uma edição sem registrar um único item não pode ser tratada como
// sucesso (incidente TWIR #681, 09/12/2026): 16 itens reais rotulados `other` pelo modelo + passe
// de cobertura caído por JSON inválido → itemsTotal 0. O chamador (`processRoundup`) fazia
// `if (cur) { …; return; }` e a edição inteira era engolida em silêncio, sem retomada possível
// (frontier `done` + o ramo de frontier do `isUrlKnown` nunca trazem a URL de volta).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// NC_HOME temporário ANTES do import (curate.js importa db.js).
process.env.NC_HOME = mkdtempSync(path.join(os.tmpdir(), 'nc-curate-lost-'));
const { curationLost } = await import('../src/curate.js');
const { db } = await import('../src/db.js');

after(() => {
  db.close();
  rmSync(process.env.NC_HOME, { recursive: true, force: true });
});

// Resumo REAL gravado pelos eventos da run #72 para a issue 681 (o caso que originou o guard).
const REAL_LOST = {
  itemsTotal: 0,
  saved: 0,
  dup: 0,
  enqueued: 0,
  byKind: { news: 0, tool: 0, release: 0 },
  skipped: { sponsor: 1, job: 1, other: 16, internal: 0, invalid: 0 },
  recovered: 0,
  sections: 2,
  sectionNames: [],
  issueDate: '2026-12-09T00:00:00-05:00',
};

test('curationLost: o caso real do TWIR #681 é PERDA (16 itens viraram other, nada salvo)', () => {
  assert.equal(curationLost(REAL_LOST), true);
});

test('curationLost: edição que salvou pelo menos 1 item NÃO é perda', () => {
  assert.equal(curationLost({ ...REAL_LOST, saved: 1, skipped: { ...REAL_LOST.skipped, other: 15 } }), false);
});

test('curationLost: edição inteira já conhecida (dup) NÃO é perda — o acervo a representa', () => {
  assert.equal(curationLost({ ...REAL_LOST, saved: 0, dup: 15 }), false);
});

test('curationLost: só sponsor/job também é perda (nada salvavel ficou registrado)', () => {
  const soSponsor = { ...REAL_LOST, skipped: { sponsor: 3, job: 2, other: 0, internal: 0, invalid: 0 } };
  assert.equal(curationLost(soSponsor), true);
});

test('curationLost: sem curadoria (null) ou abaixo do piso não são perda (o chamador já cai nos links)', () => {
  assert.equal(curationLost(null), false);
  assert.equal(curationLost(undefined), false);
  assert.equal(curationLost({ ...REAL_LOST, belowFloor: true }), false);
});

test('curationLost: resumo degenerado sem contadores é perda (default 0 não pode virar sucesso)', () => {
  assert.equal(curationLost({}), true);
  assert.equal(curationLost({ itemsTotal: 0, skipped: {} }), true);
});
