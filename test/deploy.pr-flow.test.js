// Fluxo de publicação por PR do deploy (a `main` é cofre: o ruleset exige PR + squash). O que se
// fixa aqui é a COREOGRAFIA git+gh: commit nasce numa branch efémera (nunca na main local), o PR
// sai com título Conventional, o merge é squash com delete-branch e a main local só faz
// fast-forward. Sem rede e sem repo de verdade: `git`/`gh`/export entram por injeção.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// CONTRATO DE ISOLAMENTO: NC_HOME tmp ANTES do 1º import que alcança config.js/db.js.
process.env.NC_HOME = mkdtempSync(path.join(os.tmpdir(), 'nc-deploy-pr-'));
after(() => rmSync(process.env.NC_HOME, { recursive: true, force: true }));
const {
  runDeploy, deployBranchName, waitForChecks, mergePullRequest, rollupHasFailure, DeployError,
} = await import('../src/deploy.js');

const META = (generatedAt, articles) =>
  JSON.stringify({ schemaVersion: 1, generatedAt, totals: { articles } }, null, 1) + '\n';

const ROOT_FAKE = '/repo';

/** Costura de git scriptada: responde por subcomando e REPROVA chamada inesperada. */
function mkGit(handlers) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const key = args.join(' ');
    for (const [re, out] of handlers) {
      if (re.test(key)) return typeof out === 'function' ? out(args) : out;
    }
    throw new Error(`chamada de git inesperada no teste: ${key}`);
  };
  return { run, calls };
}

const HANDLERS_PADRAO = [
  [/^rev-parse --show-toplevel$/, ROOT_FAKE],
  [/^rev-parse --abbrev-ref HEAD$/, 'main'],
  [/^remote$/, 'origin'],
  [/^remote get-url origin$/, 'git@github.com:x/y.git'], // SSH: pula o ensureGithubGitAuth
  [/^status --porcelain$/, ''],
  [/^fetch --quiet origin main$/, 'ok'],
  [/^rev-list --left-right --count origin\/main\.\.\.HEAD$/, '0\t0'],
  [/^show HEAD:webapp\/public\/data\/meta\.json$/, META('2026-07-30T00:00:00.000Z', 3751)],
  [/^status --porcelain -- webapp\/public\/data webapp\/public\/api\/v1$/, ' M webapp/public/data/articles.json'],
  [/^switch -c deploy\//, ''],
  [/^add -- /, ''],
  [/^commit --no-verify /, ''],
  [/^rev-parse --short HEAD$/, 'abc1234'],
  [/^push --no-verify origin HEAD:refs\/heads\/deploy\//, ''],
  [/^rev-parse HEAD$/, 'abc1234def'],
  [/^branch -D deploy\//, ''],
  [/^switch main$/, ''],
  [/^merge --ff-only origin\/main$/, 'Fast-forward'],
];

const DEPS_PADRAO = (gitRun, ghRun) => ({
  git: gitRun,
  gh: ghRun,
  exportWeb: () => ({ articles: 3800, bytes: 1000 }),
  exportApi: () => ({ bytes: 10 }),
  fetchLive: async () => ({ generatedAt: '2026-07-29T00:00:00.000Z', articles: 3751, bytes: 500 }),
});

test('deployBranchName: formato legível e estável', () => {
  const b = deployBranchName(new Date('2026-10-09T10:45:01.234Z'));
  assert.equal(b, 'deploy/data-2026-10-09T10-45-01');
  assert.match(deployBranchName(), /^deploy\/data-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/);
});

test('runDeploy: dado novo → branch efémera + PR + squash merge + ff da main', async () => {
  const { run: gitRun, calls } = mkGit(HANDLERS_PADRAO);
  const ghCalls = [];
  const ghRun = (args) => {
    ghCalls.push(args);
    const key = args.join(' ');
    if (key === '--version') return 'gh version 2.98.0';
    if (args[0] === 'pr' && args[1] === 'create') return 'https://github.com/x/y/pull/7';
    if (args[0] === 'pr' && args[1] === 'merge') return '';
    if (args[0] === 'api') return 'deadbeefcafe0123456789';
    throw new Error(`chamada de gh inesperada no teste: ${key}`);
  };

  const res = await runDeploy({ 'no-wait': true }, DEPS_PADRAO(gitRun, ghRun));
  assert.equal(res.status, 'pushed');
  assert.equal(res.sha, 'deadbeefcafe0123456789', 'sha = merge_commit_sha do PR (o que a Vercel constrói)');
  assert.equal(res.articles, 3800);

  // git: commit nasce na branch efémera, o push vai para ela e a main só é sincronizada no fim.
  const branch = calls.find((a) => a[0] === 'switch' && a[1] === '-c')?.[2];
  assert.match(branch, /^deploy\/data-/);
  const push = calls.find((a) => a[0] === 'push');
  assert.deepEqual(push.slice(0, 3), ['push', '--no-verify', 'origin']);
  assert.equal(push[3], `HEAD:refs/heads/${branch}`);
  const commit = calls.find((a) => a[0] === 'commit');
  assert.match(commit[3], /^chore\(data\): atualiza snapshot do webapp \+ API pública/, 'conventional: vira a mensagem do squash');
  const finalSwitch = calls.filter((a) => a[0] === 'switch').at(-1);
  assert.deepEqual(finalSwitch, ['switch', 'main'], 'volta à main local');
  assert.ok(calls.some((a) => a[0] === 'merge' && a[1] === '--ff-only'), 'main local fast-forwarda até o squash');

  // gh: PR para a main a partir da branch efémera, título Conventional, squash + delete-branch.
  const create = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'create');
  const flag = (n) => create[create.indexOf(n) + 1];
  assert.equal(flag('--base'), 'main');
  assert.equal(flag('--head'), branch);
  assert.match(flag('--title'), /^chore\(data\): /);
  const merge = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'merge');
  assert.ok(merge.includes('--squash') && merge.includes('--delete-branch'), 'squash merge e branch apagada');
  assert.ok(merge.includes('7'), 'merge pelo NÚMERO do PR');
});

test('runDeploy: falha no PR devolve hint com a branch onde o snapshot ficou', async () => {
  const { run: gitRun } = mkGit(HANDLERS_PADRAO);
  const ghRun = (args) => {
    if (args.join(' ') === '--version') return 'gh version 2.98.0';
    if (args[0] === 'pr' && args[1] === 'create') throw new Error('HTTP 403 (resource not accessible)');
    throw new Error(`chamada de gh inesperada: ${args.join(' ')}`);
  };
  await assert.rejects(
    () => runDeploy({ 'no-wait': true }, DEPS_PADRAO(gitRun, ghRun)),
    (e) => {
      assert.ok(e instanceof DeployError);
      assert.match(e.hint, /fiquei na branch deploy\/data-/, 'o hint aponta a branch com o commit');
      assert.match(e.hint, /gh pr merge --squash/, '…e como completar à mão');
      return true;
    },
  );
});

test('runDeploy: sem gh CLI aborta ANTES de exportar', async () => {
  const { run: gitRun, calls } = mkGit(HANDLERS_PADRAO);
  let exported = false;
  const deps = DEPS_PADRAO(gitRun, () => null); // gh inexistente: --version → null (allowFail)
  deps.exportWeb = () => { exported = true; return { articles: 1, bytes: 1 }; };
  await assert.rejects(
    () => runDeploy({ 'no-wait': true }, deps),
    (e) => e instanceof DeployError && /gh CLI não encontrado/.test(e.message),
  );
  assert.equal(exported, false, 'nada foi exportado/escrito antes do gate do gh');
  assert.ok(!calls.some((a) => a[0] === 'commit'), 'nenhum commit criado');
});

// ---- mergePullRequest: a corrida do CI que travou a rotina em 2026-12-07 ----

const OK_ROLLUP = JSON.stringify({
  statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }],
});
const ABERTO_OK = JSON.stringify({ state: 'OPEN', statusCheckRollup: [{ conclusion: 'SUCCESS' }] });
const POLICY = 'X Pull request x/y#7 is not mergeable: the base branch policy prohibits the merge.\n' +
  'To have the pull request merged after all the requirements have been met, add the `--auto` flag.';

/** gh roteirizado por argv EXATO (valor pode ser função, p/ sequência). */
function mkGh(handlers) {
  const calls = [];
  const run = (args, opts = {}) => {
    const key = args.join(' ');
    calls.push(key);
    const h = handlers[key];
    if (typeof h === 'function') return h(args);
    if (h !== undefined) return h;
    if (opts.allowFail) return null;
    throw new Error(`chamada de gh inesperada no teste: ${key}`);
  };
  run.calls = calls;
  return run;
}

test('rollupHasFailure: só conclusões de falha contam', () => {
  assert.equal(rollupHasFailure([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }]), false);
  assert.equal(rollupHasFailure([{ conclusion: 'FAILURE' }]), true);
  assert.equal(rollupHasFailure([{ state: 'ERROR' }]), true);
  assert.equal(rollupHasFailure([]), false);
  assert.equal(rollupHasFailure(null), false);
});

test('waitForChecks: rollup vazio desiste no registerMs (a corrida de 2026-12-07)', async () => {
  const gh = mkGh({ 'pr view 7 --json statusCheckRollup': JSON.stringify({ statusCheckRollup: [] }) });
  const t0 = Date.now();
  const rollup = await waitForChecks(7, gh, { pollMs: 5, registerMs: 20, waitMs: 2000 });
  assert.deepEqual(rollup, [], 'sem visibilidade dos checks, devolve vazio (e o merge decide)');
  assert.ok(Date.now() - t0 >= 15, 'esperou o registerMs antes de desistir');
});

test('mergePullRequest: caminho feliz mescla direto (squash + delete-branch)', async () => {
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': '',
  });
  assert.equal(await mergePullRequest(7, gh, { pollMs: 1, waitMs: 100 }), true);
  assert.ok(!gh.calls.includes('pr merge 7 --squash --auto'), 'não precisou de auto-merge');
});

test('mergePullRequest: ruleset ainda bloqueia → auto-merge e espera o MERGED', async () => {
  const gh = mkGh({
    // O cenário REAL de 07/12: o rollup local já se diz terminal, mas o merge é recusado pelo
    // ruleset porque o tests-ok (pós-test) ainda não reportou. O auto-merge fecha a janela.
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => { throw new Error(POLICY); },
    'pr merge 7 --squash --auto': '',
    'pr view 7 --json state,statusCheckRollup': JSON.stringify({ state: 'MERGED', statusCheckRollup: [] }),
  });
  assert.equal(await mergePullRequest(7, gh, { pollMs: 1, waitMs: 500 }), true);
  assert.ok(gh.calls.includes('pr merge 7 --squash --auto'), 'habilitou o auto-merge');
  assert.ok(gh.calls.includes('pr view 7 --json state,statusCheckRollup'), 'confirmou o MERGED');
});

test('mergePullRequest: auto-merge indisponível → volta a tentar o merge direto', async () => {
  let tries = 0;
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => {
      tries += 1;
      if (tries === 1) throw new Error(POLICY);
      return '';
    },
    'pr merge 7 --squash --auto': () => { throw new Error('Auto merge is not allowed for this repository'); },
    'pr view 7 --json state,statusCheckRollup': ABERTO_OK,
  });
  assert.equal(await mergePullRequest(7, gh, { pollMs: 1, waitMs: 500 }), true);
  assert.equal(tries, 2, 'segunda tentativa do merge direto passou');
});

test('mergePullRequest: CI vermelho aborta cedo (sem esperar o teto)', async () => {
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => { throw new Error(POLICY); },
    'pr merge 7 --squash --auto': '',
    'pr view 7 --json state,statusCheckRollup': JSON.stringify({
      state: 'OPEN', statusCheckRollup: [{ conclusion: 'FAILURE' }],
    }),
  });
  await assert.rejects(
    () => mergePullRequest(7, gh, { pollMs: 1, waitMs: 60_000 }),
    (e) => e instanceof DeployError && /CI vermelho/.test(e.message),
  );
});

test('mergePullRequest: PR sem merge até o teto falha com hint acionável', async () => {
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => { throw new Error(POLICY); },
    'pr merge 7 --squash --auto': '',
    'pr view 7 --json state,statusCheckRollup': ABERTO_OK,
  });
  await assert.rejects(
    () => mergePullRequest(7, gh, { pollMs: 5, waitMs: 30 }),
    (e) => e instanceof DeployError
      && /não foi mesclado/.test(e.message)
      && /gh pr checks 7/.test(e.hint),
  );
});

test('mergePullRequest: erro definitivo do gh (conflito) falha na hora, sem auto-merge', async () => {
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => {
      throw new Error('Pull request is not mergeable: the merge commit cannot be cleanly created');
    },
  });
  await assert.rejects(
    () => mergePullRequest(7, gh, { pollMs: 1, waitMs: 1000 }),
    (e) => e instanceof DeployError && /merge commit cannot be cleanly created/.test(e.message),
  );
  assert.ok(!gh.calls.includes('pr merge 7 --squash --auto'), 'conflito não é corrida de CI');
});

test('mergePullRequest: head atrasada → gh pr update-branch e mescla no retry', async () => {
  let tries = 0;
  const gh = mkGh({
    'pr view 7 --json statusCheckRollup': OK_ROLLUP,
    'pr merge 7 --squash --delete-branch': () => {
      tries += 1;
      if (tries === 1) {
        throw new Error('X Pull request #7 is not mergeable: the head branch is not up to date with the base branch.');
      }
      return '';
    },
    'pr update-branch 7': '',
  });
  assert.equal(await mergePullRequest(7, gh, { pollMs: 1, waitMs: 500 }), true);
  assert.ok(gh.calls.includes('pr update-branch 7'), 'atualizou a branch antes de mesclar');
  assert.equal(tries, 2, 'merge direto tentado de novo depois do update-branch');
});
