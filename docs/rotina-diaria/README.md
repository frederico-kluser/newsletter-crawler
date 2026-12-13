# Rotina diária — newsletter-crawler no Mac mini

**Estado (2026-12-10):** instalada e autocurável (ver “Autocura, auto-merge e retentativas” abaixo).
Site de produção: <https://frederico-kluser.github.io/>. O projeto Vercel antigo foi deletado
(a URL antiga responde 404); o site novo vive no GitHub Pages.

## O que acontece

Todo dia às **05:00 (America/Sao_Paulo)** o LaunchDaemon `com.nc.daily-crawl` abre uma
sessão SSH local e executa `scripts/rotina-diaria.sh run` (com **retentativas às 09:00 e 15:00**
caso a run do dia não tenha concluído; a guarda de frescura de 12 h salta as retentativas quando
ela já correu OK):

1. **Coleta** — `crawl --since 2026-01-01` em todas as fontes (incremental: dedup por URL +
   cursor por fonte; só notícias novas, nunca sobrescreve o acervo).
2. **Base** — `finish` drena verify/classify/summarize pendentes.
3. **Deploy** — `deploy --no-wait`: export do snapshot com o guard anti-encolhimento, commit
   numa branch efémera, PR + squash merge (a `main` é cofre).
4. **Publicação** — dispara o workflow `.github/workflows/deploy.yml` do repo
   `frederico-kluser/frederico-kluser.github.io` e faz polling de `data/meta.json` até o
   `generatedAt` novo estar no ar. O site é um artefacto do GitHub Pages (sem commits de 200 MB).

O `RunAtLoad` cobre reboot/queda de energia; a **guarda de frescura de 12 h** evita repetir a
coleta se o job já correu. O lock é o **mesmo** do comando manual (`mkdir` + PID), então a rotina
e `npm run atualizar` nunca se sobrepõem.

## Autocura, auto-merge e retentativas (incidente 2026-12-07→10)

Em 07/12 a run coletou e exportou (22 106 artigos) e abriu o PR #45, mas o `gh pr merge` foi
tentado enquanto o `tests-ok` ainda corria (o `waitForChecks` devolveu um rollup vazio ao fim do
`registerMs` de 90 s). O GitHub recusou (“base branch policy prohibits the merge”) e o deploy
abortou deixando o repo na branch `deploy/data-2026-12-07T08-06-34`. O preflight passou a acusar
“repo não está na main” e a rotina morreu às 05:00 de 08, 09 e 10/12 — o site ficou **3 dias** no
snapshot de 06/12 (em 10/12 o dono pediu a recuperação e a correção). O que foi instalado:

1. **Auto-merge no deploy** (`mergePullRequest` em `src/deploy.js`): se o merge direto for recusado
   pelo ruleset, habilita `gh pr merge --auto` e espera o PR virar `MERGED` (aborta cedo em CI
   vermelho; teto de 10 min). É o SERVIDOR que espera o `tests-ok` — sem corrida no cliente.
2. **Autocura no preflight** (`scripts/rotina-diaria.sh`): se o repo estiver numa branch
   `deploy/data-*` com a árvore limpa, volta para a `main` (`switch` + `pull --ff-only`) e a
   coleta do dia continua, em vez de morrer.
3. **Retentativas** no LaunchDaemon: 05:00, 09:00 e 15:00 (a guarda de frescura de 12 h salta as
   retentativas quando a run do dia já terminou OK).

O PR #45 foi mesclado à mão em 10/12 (`gh pr merge 45 --squash`) e o Pages publicou o snapshot;
em seguida a rotina rodou com `--force` e publicou o acervo do dia.

## Porque SSH local (e não o script direto no launchd)

Um job de launchd — mesmo root — não lê `/Volumes/Ext2TB` (TCC de volume removível): o `node`
hanga no prompt TCC sem GUI e o `bash` escreve com `Operation not permitted`. A sessão SSH local
herda a Full Disk Access do `sshd-keygen-wrapper` (o mesmo padrão do `com.ondokai.mac-kluser-web`).
Ver `docs/rotina-diaria/dossie-pesquisa.md` (E1/E3).

## Comandos

```bash
# estado: última execução, lock, saldo OpenRouter, snapshot no ar, log
bash scripts/rotina-diaria.sh status

# só checagens (não gasta): TCC/node, gh, site, banco, chave, espaço
bash scripts/rotina-diaria.sh preflight

# rodar agora, ignorando a guarda de frescura
bash scripts/rotina-diaria.sh run --force

# testar o canal de alerta (local + e-mail, se NC_SMTP_URL estiver configurado)
bash scripts/rotina-diaria.sh send-test

# instalar / verificar / desinstalar o LaunchDaemon
bash scripts/install-rotina-diaria.sh install
bash scripts/install-rotina-diaria.sh check
bash scripts/install-rotina-diaria.sh uninstall
```

`npm run atualizar` agora delega em `scripts/rotina-diaria.sh run --force` (caminho de produção).
O fluxo Vercel antigo continua acessível com `NC_LEGACY_VERCEL=1 bash scripts/coletar-e-publicar.sh`.

## Alertas

- **Local (sempre):** notificação do macOS quando disponível + log
  `~/.newsletter-crawler/logs/rotina-diaria.log` (rotação 5 MiB) e heartbeat
  `~/.local/state/nc-daily/last-run.json`.
- **E-mail (opcional, desligado por omissão):** quando `NC_SMTP_URL` existir em
  `~/.newsletter-crawler/.env`, cada run envia um resumo (sucesso) ou um alerta com as últimas
  40 linhas do log (falha), para `NC_MAIL_TO` (default `fkluser@icloud.com`).

### Ativar o e-mail (iCloud)

1. Crie uma **senha de app** em <https://appleid.apple.com> → *Sign-In and Security* →
   *App-Specific Passwords* (etiqueta: `Mac mini rotina`).
2. Acrescente ao `~/.newsletter-crawler/.env` (não cole a senha no chat):

   ```sh
   NC_SMTP_URL=smtps://fkluser@icloud.com:SENHA_DE_APP@smtp.mail.me.com:465
   NC_MAIL_TO=fkluser@icloud.com
   NC_MAIL_FROM=fkluser@icloud.com
   ```

3. `chmod 600 ~/.newsletter-crawler/.env` e teste:

   ```bash
   bash scripts/rotina-diaria.sh send-test
   ```

Também aceita `smtp://host:587` (STARTTLS) e qualquer provedor (Gmail/Brevo/Mailgun) no
`NC_SMTP_URL`. O script `scripts/notify-email.py` lê o `.env`, nunca imprime a senha e tem
`--dry-run`.

## OpenRouter

A chave fica em `~/.newsletter-crawler/.env` (`OPENROUTER_API_KEY`); o relatório mostra o saldo
`total_credits - total_usage` e avisa abaixo de `NC_MIN_OPENROUTER_USD` (default US$ 3). Em
2026-11-26 o saldo era ~US$ 11,36. Sem créditos o crawl falha com HTTP 402 e o alerta de falha
chega pelo canal local/e-mail.

## Estrutura e ficheiros

| Peça | Onde |
| --- | --- |
| Wrapper da rotina | `scripts/rotina-diaria.sh` |
| Notificador SMTP | `scripts/notify-email.py` |
| Instalador do LaunchDaemon | `scripts/install-rotina-diaria.sh` |
| Job launchd | `/Library/LaunchDaemons/com.nc.daily-crawl.plist` |
| Chave SSH local | `~/.ssh/nc-daily_ed25519` (forced command + `restrict` + `from=127.0.0.1`) |
| Estado | `~/.local/state/nc-daily/last-run.json` |
| Lock (compartilhado com o comando manual) | `~/.local/state/newsletter-crawler/coletar-e-publicar.lock` |
| Log | `~/.newsletter-crawler/logs/rotina-diaria.log` |
| Log do launchd | `~/.newsletter-crawler/logs/launchd-nc-daily.log` |
| Deploy do site | `frederico-kluser/frederico-kluser.github.io` → `.github/workflows/deploy.yml` |

## Ajustes por variável de ambiente

| Variável | Default | O que faz |
| --- | --- | --- |
| `NC_SINCE` | `2026-01-01` | piso da janela do crawl |
| `NC_FRESH_HOURS` | `12` | guarda de frescura: não repete a run se a última deu OK há menos disso |
| `NC_DEPLOY_WAIT` | `1800` | limite (s) do polling do site depois do dispatch (a propagação do Pages varia: ~50 s no normal, 538 s medido em 2026-12-13) |
| `NC_NET_WAIT` | `600` | **espera de rede** antes do preflight de `run` (`0` desliga). Existe porque o job de boot pode acordar a máquina antes da rede: em 2026-12-04 05:01 o preflight falhou com “gh não autenticado” + “site não respondeu” (o `gh auth status` valida o token contra a API — sem rede ele reporta não autenticado) |
| `NC_MIN_OPENROUTER_USD` | `3` | abaixo disso o relatório avisa do saldo |
| `NC_SITE_URL` | `https://frederico-kluser.github.io` | site conferido no polling |

## Problemas comuns

- **`preflight FALHOU` / “projeto ilegível (TCC/FDA?)”:** a sessão usada não tem FDA. Teste por
  SSH (`ssh macmini`), não pelo Terminal.app; confirme Remote Login (ⓘ) → “Allow full disk access
  for remote users”.
- **Preflight falhou com “gh não autenticado” + “site não respondeu” logo após um reboot:** os
  dois checks dependem de rede (`gh auth status` fala com a API). Com `NC_NET_WAIT` > 0 a run
  espera a rede em vez de falhar; se a máquina reiniciou no MEIO de um crawl, a run anterior fica
  `running` órfã no banco e o próximo crawl a reaproveita (`resetInProgress`) — não é preciso
  intervir.
- **`lock ocupado`:** há uma run manual/da rotina a correr. O PID morto é assumido
  automaticamente; se for um falso positivo após reboot, remova
  `~/.local/state/newsletter-crawler/coletar-e-publicar.lock`.
- **Rotina falhou no deploy e o repo ficou numa branch `deploy/data-*`:** desde 10/12 o preflight
  se **autocura** na execução seguinte (volta à `main` e coleta); o PR antigo pode ser
  mesclado/fechado à mão. `bash scripts/rotina-diaria.sh run --force` recupera na hora.
- **Site atrasado:** veja o run em
  <https://github.com/frederico-kluser/frederico-kluser.github.io/actions>; a rotina faz polling
  de 15 min. O workflow também tem `workflow_dispatch` e um agendamento diário de segurança.
- **E-mail não chega:** rode `send-test`; confira `NC_SMTP_URL` e o log. O iCloud exige a senha
  de app (não a senha da conta).
- **Saldo OpenRouter:** o `status` mostra o restante; recarregue em
  <https://openrouter.ai/settings/credits>.
- **`/admin`:** a página é estática no Pages; o backend Vercel (JEV × webhook) não existe no
  GitHub Pages. O site público e a API `/api/v1/corpus.json` funcionam.
