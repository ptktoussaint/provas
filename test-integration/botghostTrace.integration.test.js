const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

// Rastreabilidade e robustez do caminho de avisos DAFP (disparo do webhook →
// claim → ack → vencimento da reserva). Nunca chama o BotGhost nem o Discord
// reais: um "BotGhost de teste" faz as mesmas chamadas HTTP que o evento real.

let db;
let M;
const envRef = { current: null };
let api;
let logs;

const STUDENT = '700000000000000101';
const EVALUATOR = '700000000000000202';
const DAFP_CHANNEL = '1226642999551987823';
const BASE = '810000000000000001';
const ROLE_ASP = '810000000000000003';
const MSG = '1400000000000000010';

before(async () => {
  db = await H.setupDb();
  M = {
    Exam: require('../models/Exam'),
    ExamAttempt: require('../models/ExamAttempt'),
    Notification: require('../models/IntegrationNotification'),
    lifecycle: require('../lib/examLifecycle'),
    notifications: require('../botghost/notifications'),
    templates: require('../botghost/templates/store'),
    trace: require('../botghost/trace'),
    NotificationDispatcher: require('../botghost/dispatcher').NotificationDispatcher,
  };
});
after(async () => { await db.teardown(); });

beforeEach(async () => {
  await db.reset();
  logs = [];
  M.trace.setSink((line) => logs.push(JSON.parse(line)));
  envRef.current = H.testEnv();
  await H.saveDefaultConfig({
    operatorIds: { generate: H.OPERATOR, results: H.OPERATOR, promote: H.OPERATOR },
    dafp: { resultChannelId: DAFP_CHANNEL, baseRoleId: BASE },
  });
  api = await H.startApi(envRef);
  const e = await H.seedExam({ name: 'Aspirante', questions: 10, points: 1 });
  await M.Exam.updateOne({ _id: e._id }, { $set: { slug: 'aspirante', group: 'DAFP', autoApproval: true, passingScore: 7, approvedRoleId: ROLE_ASP } });
});
afterEach(async () => { await api.close(); M.trace.setSink(null); });

let seq = 0;
async function createRoom() {
  seq += 1;
  const r = await api.call('POST', '/dafp/rooms', { ...H.dafpActorFields(), student: STUDENT, supervisorDiscordId: EVALUATOR, examSlug: 'aspirante', idempotencyKey: `trace-${seq}` });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data.roomId;
}

// Prova completa de UM aluno: início (Role base sai) e fim (resultado + devolução).
async function oneFinishedResult() {
  const roomId = await createRoom();
  const { attempt } = await M.lifecycle.startOrResumeAttempt(roomId);
  const doc = await M.ExamAttempt.findById(attempt._id);
  doc.snapshot.forEach((q, i) => { q.selectedKey = i < 8 ? q.correctKey : (q.correctKey === 'A' ? 'B' : 'A'); q.isCorrect = i < 8; });
  await doc.save();
  await M.lifecycle.finalizeAttempt(doc, 'manual');
  return attempt._id;
}

const byKey = (key) => M.Notification.findOne({ key });
const claim = (n) => api.call('POST', `/notifications/${n._id}/claim`, {});
const ack = (n, body) => api.call('POST', `/notifications/${n._id}/ack`, body);
const events = (name) => logs.filter((l) => l.event === name);

// O "BotGhost de teste": o que o evento real faz ao receber o webhook.
async function botghostRuns(notificationId) {
  const n = await M.Notification.findById(notificationId);
  const c = await claim(n);
  if (c.status !== 200) return { c };
  const d = c.body.data;
  const body = { leaseToken: d.leaseToken, outcome: 'delivered', channelId: d.channelId };
  if (d.publishMessage === 'true') body.messageId = MSG;
  return { c, a: await ack(n, body), d };
}

test('UM resultado DAFP, ponta a ponta: disparo → claim → ack, com rastro completo e sem segredos', async () => {
  const attemptId = await oneFinishedResult();
  const hook = H.fakeWebhook();
  const dispatcher = new M.NotificationDispatcher({ getEnv: () => envRef.current, fetchImpl: hook.fetchImpl, log: H.silentLog, gapMs: 0 });
  dispatcher.stopped = false;

  // O despachante dispara o webhook de cada aviso pendente (início já foi
  // reservado? não: ainda pendente). Resultado e devolução saem juntos.
  await dispatcher.tick();
  const fired = hook.calls.map((c) => ({ id: c.body.variables[0].value, kind: c.body.variables[1].value }));
  const kinds = fired.map((f) => f.kind).sort();
  assert.ok(kinds.includes('result'), 'resultado disparado');
  const result = await byKey(`result:${attemptId}`);
  assert.equal(result.status, 'dispatched');
  assert.match(result.history.map((h) => `${h.event}:${h.detail || ''}`).join('|'), /webhook_ok:HTTP 200 em \d+ ms/);

  // O BotGhost reserva e confirma o resultado.
  const run = await botghostRuns(result._id);
  assert.equal(run.c.status, 200, JSON.stringify(run.c.body));
  assert.equal(run.d.notificationActionType, 'DAFP_FINISHED');
  assert.equal(run.d.channelId, DAFP_CHANNEL, 'canal de destino do resultado DAFP');
  assert.equal(run.d.action, 'send');
  assert.equal(run.a.status, 200, JSON.stringify(run.a.body));
  assert.equal(run.a.body.code, 'acked');

  const done = await M.Notification.findById(result._id).lean();
  assert.equal(done.status, 'delivered');
  assert.equal(done.message.messageId, MSG);
  assert.deepEqual(done.history.map((h) => h.event), ['created', 'webhook_ok', 'claimed', 'delivered']);

  // Devolução disparada junto: o resultado já devolveu a Role base, então o
  // aviso próprio sai da fila e o claim dele diz "nada a fazer" (sem ADD duplo).
  const restore = await byKey(`dafp_restore:${attemptId}`);
  assert.equal(restore.status, 'cancelled');
  assert.equal((await claim(restore)).status, 410);

  // Rastro estruturado: disparo (status HTTP + duração), claim e ack.
  const d = events('webhook_dispatch').find((e) => e.notificationId === String(result._id));
  assert.equal(d.kind, 'result');
  assert.equal(d.httpStatus, 200);
  assert.equal(d.ok, true);
  assert.equal(typeof d.durationMs, 'number');
  const hc = events('http_claim').find((e) => e.notificationId === String(result._id));
  assert.equal(hc.httpStatus, 200);
  assert.equal(hc.code, 'claimed');
  assert.ok(events('claim_accepted').some((e) => e.notificationId === String(result._id) && e.action === 'send' && typeof e.durationMs === 'number'));
  const ha = events('ack_accepted').find((e) => e.notificationId === String(result._id));
  assert.equal(ha.tokenMatches, true);
  assert.equal(ha.messageIdValid, true);
  assert.equal(ha.outcome, 'delivered');
  assert.equal(events('http_ack').find((e) => e.notificationId === String(result._id)).httpStatus, 200);

  // Nada sensível nos Logs: nem token da reserva, nem chaves, nem URL do webhook.
  const text = JSON.stringify(logs);
  for (const secret of [run.d.leaseToken, H.KEY, 'chave-do-modulo-webhooks', H.WEBHOOK_URL, 'api.botghost.com']) assert.ok(!text.includes(secret), `log não contém ${String(secret).slice(0, 12)}…`);
});

test('resultado e devolução da Role base reservados ao MESMO tempo: ambos concluem, cada ack no seu aviso', async () => {
  const attemptId = await oneFinishedResult();
  const result = await byKey(`result:${attemptId}`);
  const restore = await byKey(`dafp_restore:${attemptId}`);
  const [r1, r2] = await Promise.all([claim(result), claim(restore)]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.data.notificationId, String(result._id));
  assert.equal(r2.body.data.notificationId, String(restore._id));
  assert.notEqual(r1.body.data.leaseToken, r2.body.data.leaseToken);
  // Cada ack só vale para a SUA reserva: o token trocado é recusado e deixa rastro.
  const crossed = await ack(restore, { leaseToken: r1.body.data.leaseToken, outcome: 'delivered' });
  assert.equal(crossed.status, 409);
  assert.equal((await M.Notification.findById(restore._id).lean()).status, 'claimed', 'a reserva certa continua válida');
  const [a1, a2] = await Promise.all([
    ack(result, { leaseToken: r1.body.data.leaseToken, outcome: 'delivered', messageId: MSG, channelId: DAFP_CHANNEL }),
    ack(restore, { leaseToken: r2.body.data.leaseToken, outcome: 'delivered' }),
  ]);
  assert.equal(a1.body.code, 'acked');
  assert.equal(a2.body.code, 'acked');
  for (const n of [result, restore]) assert.equal((await M.Notification.findById(n._id).lean()).status, 'delivered');
  const refused = events('ack_refused').find((e) => e.notificationId === String(restore._id));
  assert.equal(refused.code, 'lease_mismatch');
  assert.equal(refused.tokenSent, true);
  assert.equal(refused.tokenMatches, false);
});

test('erro inesperado no claim: a reserva é desfeita (nunca fica "ambíguo" sem entrega), com motivo e Log', async () => {
  const attemptId = await oneFinishedResult();
  const result = await byKey(`result:${attemptId}`);
  await M.Notification.updateOne({ _id: result._id }, { $set: { dispatchAttempts: 1 } });
  const original = M.templates.getPublished;
  M.templates.getPublished = async () => { throw new Error('falha simulada ao ler o modelo'); };
  try {
    const c = await claim(result);
    assert.equal(c.status, 500);
    assert.equal(c.body.code, 'claim_error');
    const after = await M.Notification.findById(result._id).lean();
    assert.equal(after.status, 'pending', 'volta para a fila, não fica reservado');
    assert.equal(after.lease.token, null);
    assert.equal(after.lease.action, null);
    assert.match(after.lastError, /nada foi entregue ao BotGhost/);
    assert.ok(after.history.some((h) => h.event === 'claim_error' && /falha simulada/.test(h.detail)));
    const e = events('claim_error')[0];
    assert.equal(e.notificationId, String(result._id));
    assert.equal(e.kind, 'result');
    assert.equal(e.httpStatus, 500);
    assert.equal(e.to, 'pending');
    // Persistindo, esgota em "com falha" em vez de repetir para sempre.
    await M.Notification.updateOne({ _id: result._id }, { $set: { status: 'pending', dispatchAttempts: 6, nextDispatchAt: new Date() } });
    assert.equal((await claim(result)).status, 500);
    assert.equal((await M.Notification.findById(result._id).lean()).status, 'failed');
  } finally {
    M.templates.getPublished = original;
  }
  // Corrigido o problema, o mesmo aviso é reservado e entregue normalmente.
  await M.Notification.updateOne({ _id: result._id }, { $set: { status: 'pending', dispatchAttempts: 0, nextDispatchAt: new Date() } });
  const run = await botghostRuns(result._id);
  assert.equal(run.a.body.code, 'acked');
});

test('vencimento da reserva: ENVIO sem ack vira ambíguo; claim incompleto (sem conteúdo entregue) volta para a fila', async () => {
  const attemptId = await oneFinishedResult();
  const result = await byKey(`result:${attemptId}`);
  const restore = await byKey(`dafp_restore:${attemptId}`);
  // 1) BotGhost recebeu o conteúdo de ENVIO e não confirmou: ambíguo (conservador).
  assert.equal((await claim(result)).status, 200);
  await M.Notification.updateOne({ _id: result._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
  await M.notifications.expireLeases();
  let r = await M.Notification.findById(result._id).lean();
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.lease.action, 'send');
  const le = events('lease_expired').find((e) => e.notificationId === String(result._id));
  assert.equal(le.to, 'ambiguous');
  assert.equal(le.action, 'send');
  assert.ok(le.leaseAgeMs >= 0);

  // 2) Reserva que venceu SEM o site ter entregado conteúdo (action nulo):
  //    nada pode ter sido publicado — não é ambíguo.
  await M.Notification.updateOne({ _id: restore._id }, { $set: { status: 'claimed', 'lease.token': 'x'.repeat(32), 'lease.claimedAt': new Date(Date.now() - 200000), 'lease.until': new Date(Date.now() - 1000), 'lease.action': null, dispatchAttempts: 1 } });
  await M.notifications.expireLeases();
  r = await M.Notification.findById(restore._id).lean();
  assert.equal(r.status, 'pending');
  assert.match(r.lastError, /nada foi entregue ao BotGhost/);
  assert.ok(r.history.some((h) => h.event === 'lease_expired_no_content'));
  assert.equal(events('lease_expired').filter((e) => e.notificationId === String(restore._id)).at(-1).to, 'pending');
  // Esgotadas as tentativas: "com falha" com o motivo.
  await M.Notification.updateOne({ _id: restore._id }, { $set: { status: 'claimed', 'lease.until': new Date(Date.now() - 1000), 'lease.action': null, dispatchAttempts: 6 } });
  await M.notifications.expireLeases();
  assert.equal((await M.Notification.findById(restore._id).lean()).status, 'failed');

  // 3) A nova reserva zera a ação anterior (não herda "send" de uma tentativa velha).
  await M.Notification.updateOne({ _id: result._id }, { $set: { status: 'pending', nextDispatchAt: new Date() } });
  const original = M.templates.getPublished;
  M.templates.getPublished = async () => { throw new Error('x'); };
  try { await claim(result); } finally { M.templates.getPublished = original; }
  assert.equal((await M.Notification.findById(result._id).lean()).lease.action, null);
});

test('ack recusado sempre deixa rastro (Log + histórico): messageId inválido, token errado, JSON ilegível; ack certo ainda vale', async () => {
  const attemptId = await oneFinishedResult();
  const result = await byKey(`result:${attemptId}`);
  const c = await claim(result);
  const token = c.body.data.leaseToken;

  const noId = await ack(result, { leaseToken: token, outcome: 'delivered', messageId: '' });
  assert.equal(noId.status, 400);
  assert.equal(noId.body.code, 'invalid_message_id');
  const badTok = await ack(result, { leaseToken: 'ffffffffffffffffffffffffffffffff', outcome: 'delivered', messageId: MSG });
  assert.equal(badTok.status, 409);
  const raw = await api.call('POST', `/notifications/${result._id}/ack`, undefined, { raw: '{"leaseToken": "abc", "messageId": }' });
  assert.equal(raw.status, 400);
  assert.equal(raw.body.code, 'invalid_json');

  const hist = (await M.Notification.findById(result._id).lean()).history.filter((h) => h.event === 'ack_refused' || h.event === 'ack_refused').map((h) => h.detail);
  assert.ok(hist.some((d) => /invalid_message_id/.test(d) && /token confere/.test(d)), 'messageId inválido com token certo');
  assert.ok(hist.some((d) => /lease_mismatch/.test(d) && /token não confere/.test(d)), 'token errado');
  assert.ok(hist.some((d) => /invalid_json/.test(d)), 'JSON ilegível');
  const refused = events('ack_refused');
  assert.ok(refused.some((e) => e.code === 'invalid_message_id' && e.tokenMatches === true && e.messageIdValid === false && e.hasMessageId === false));
  assert.ok(events('http_ack').some((e) => e.httpStatus === 400 && e.code === 'invalid_json'));
  assert.ok(!JSON.stringify(logs).includes(token), 'o token da reserva nunca vai para o Log');

  // As recusas não estragaram a reserva: o ack correto ainda é aceito.
  const ok = await ack(result, { leaseToken: token, outcome: 'delivered', messageId: MSG, channelId: DAFP_CHANNEL });
  assert.equal(ok.body.code, 'acked');

  // Ack atrasado, depois de vencer (ambíguo), com o token certo: resolve com o ID real.
  const attempt2 = await oneFinishedResult();
  const second = await byKey(`result:${attempt2}`);
  const c2 = await claim(second);
  await M.Notification.updateOne({ _id: second._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
  await M.notifications.expireLeases();
  assert.equal((await M.Notification.findById(second._id).lean()).status, 'ambiguous');
  const late = await ack(second, { leaseToken: c2.body.data.leaseToken, outcome: 'delivered', messageId: MSG, channelId: DAFP_CHANNEL });
  assert.equal(late.body.code, 'acked');
  assert.ok((await M.Notification.findById(second._id).lean()).history.some((h) => h.event === 'late_ack_resolved'));
});

test('webhook com falha: status HTTP e duração ficam no histórico e no Log (200 do disparo não prova publicação)', async () => {
  const attemptId = await oneFinishedResult();
  const hook = H.fakeWebhook();
  hook.state.respond = () => ({ status: 429, body: '{}', headers: { 'retry-after': '5' } });
  const dispatcher = new M.NotificationDispatcher({ getEnv: () => envRef.current, fetchImpl: hook.fetchImpl, log: H.silentLog, gapMs: 0 });
  dispatcher.stopped = false;
  await dispatcher.tick();
  const result = await byKey(`result:${attemptId}`);
  assert.equal(result.status, 'pending');
  assert.match(result.history.find((h) => h.event === 'webhook_retry').detail, /HTTP 429 em \d+ ms/);
  const d = events('webhook_dispatch').find((e) => e.notificationId === String(result._id));
  assert.equal(d.ok, false);
  assert.equal(d.httpStatus, 429);
  // Disparo com 200 que o evento do BotGhost nunca reserva: não conta como entregue.
  hook.state.respond = () => ({ status: 200, body: '{}' });
  await M.Notification.updateOne({ _id: result._id }, { $set: { nextDispatchAt: new Date() } });
  await dispatcher.tick();
  let r = await M.Notification.findById(result._id).lean();
  assert.equal(r.status, 'dispatched');
  await M.Notification.updateOne({ _id: result._id }, { $set: { dispatchedAt: new Date(Date.now() - 4 * 60 * 1000) } });
  await M.notifications.expireLeases();
  r = await M.Notification.findById(result._id).lean();
  assert.equal(r.status, 'pending');
  assert.ok(r.history.some((h) => h.event === 'not_claimed_retry'));
  assert.ok(events('dispatch_not_claimed').some((e) => e.notificationId === String(result._id)));
});

test('corpo ilegível SEM a chave certa não deixa rastro no histórico do aviso (só com chave válida)', async () => {
  const attemptId = await oneFinishedResult();
  const result = await byKey(`result:${attemptId}`);
  const before = (await M.Notification.findById(result._id).lean()).history.length;
  const noKey = await api.call('POST', `/notifications/${result._id}/ack`, undefined, { raw: '{"x": }', key: null });
  assert.equal(noKey.status, 400);
  const wrongKey = await api.call('POST', `/notifications/${result._id}/ack`, undefined, { raw: '{"x": }', key: 'chave-errada-chave-errada-chave-errada-123' });
  assert.equal(wrongKey.status, 400);
  assert.equal((await M.Notification.findById(result._id).lean()).history.length, before, 'histórico intacto');
  const ok = await api.call('POST', `/notifications/${result._id}/ack`, undefined, { raw: '{"x": }' });
  assert.equal(ok.status, 400);
  assert.equal((await M.Notification.findById(result._id).lean()).history.length, before + 1, 'com chave válida, registra');
});

// Claim do início da prova (DAFP_STARTED): os cinco campos que o evento do
// BotGhost usa para tirar a Role base, com valor e tipo exatos.
test('claim DAFP_STARTED: cinco campos de cargo no contrato, diagnóstico gravado e sem segredos', async () => {
  const roomId = await createRoom();
  const { attempt } = await M.lifecycle.startOrResumeAttempt(roomId);
  const n = await byKey(`dafp_started:${attempt._id}`);
  assert.ok(n, 'aviso de início criado');

  const c = await claim(n);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const d = c.body.data;
  // Contrato: tudo texto; posição 1 = REMOVE da Role base para o aluno.
  assert.equal(d.notificationActionType, 'DAFP_STARTED');
  assert.equal(d.roleAction1Enabled, 'true');
  assert.equal(d.roleAction1Type, 'REMOVE');
  assert.equal(d.roleAction1RoleId, BASE);
  assert.equal(d.roleAction1MemberDiscordId, STUDENT);
  assert.equal(d.publishMessage, 'false');
  for (const k of ['notificationActionType', 'roleAction1Enabled', 'roleAction1Type', 'roleAction1RoleId', 'roleAction1MemberDiscordId']) {
    assert.equal(typeof d[k], 'string', `${k} é texto`);
  }
  // Nome "roleActionEnabled" (sem número) NÃO existe no contrato.
  assert.equal(d.roleActionEnabled, undefined);

  // Diagnóstico gravado no aviso (o corpo do claim não é guardado).
  const saved = await M.Notification.findById(n._id).lean();
  const diag = saved.lease.claimDiag;
  assert.equal(diag.notificationActionType, 'DAFP_STARTED');
  assert.equal(diag.slot1.enabled, 'true');
  assert.equal(diag.slot1.enabledType, 'string');
  assert.equal(diag.slot1.type, 'REMOVE');
  assert.equal(diag.slot1.roleId, BASE);
  assert.equal(diag.slot1.memberDiscordId, STUDENT);
  assert.equal(diag.slot1.roleIdIsSnowflake, true);
  assert.equal(diag.roleIdEqualsConfiguredBase, true);
  assert.equal(diag.roleIdEqualsNoticeRole, true);
  assert.equal(diag.memberEqualsNoticeMember, true);
  assert.ok(!JSON.stringify(diag).includes(d.leaseToken), 'diagnóstico sem leaseToken');

  const accepted = events('claim_accepted').find((l) => l.notificationId === String(n._id));
  assert.equal(accepted.actionType, 'DAFP_STARTED');
  assert.equal(accepted.role1Enabled, 'true');
  assert.equal(accepted.role1Type, 'REMOVE');
  assert.equal(accepted.role1IdIsConfiguredBase, true);
  assert.equal(accepted.role1MemberIsNoticeMember, true);
  const logText = JSON.stringify(logs);
  assert.ok(!logText.includes(d.leaseToken), 'log sem leaseToken');
  assert.ok(!logText.includes(STUDENT), 'log sem ID do aluno');
});

test('claim com Role base trocada depois do início: diagnóstico mostra a diferença', async () => {
  const roomId = await createRoom();
  const { attempt } = await M.lifecycle.startOrResumeAttempt(roomId);
  const n = await byKey(`dafp_started:${attempt._id}`);
  // O aluno começou com BASE; a configuração mudou depois.
  await H.saveDefaultConfig({
    operatorIds: { generate: H.OPERATOR, results: H.OPERATOR, promote: H.OPERATOR },
    dafp: { resultChannelId: DAFP_CHANNEL, baseRoleId: '810000000000000009' },
  });
  const c = await claim(n);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.data.roleAction1RoleId, BASE, 'usa a Role removida no início');
  const diag = (await M.Notification.findById(n._id).lean()).lease.claimDiag;
  assert.equal(diag.roleIdEqualsConfiguredBase, false);
  assert.equal(diag.roleIdEqualsNoticeRole, true);
});
