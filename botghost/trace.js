// Log estruturado (uma linha JSON por evento) do caminho dos avisos:
// disparo do webhook → claim → ack → vencimento da reserva. Serve para os
// Logs do Render responderem "o que aconteceu com este aviso" sem abrir o
// banco. SÓ campos de uma lista fixa: nunca leaseToken, chave do site, chave
// ou URL do webhook, links de prova, nomes ou conteúdo de mensagens.
const ALLOWED = new Set([
  'notificationId', 'kind', 'attempt', 'httpStatus', 'durationMs', 'ok', 'code', 'outcome', 'action', 'claimCount',
  'leaseAgeMs', 'from', 'to', 'reason', 'tokenSent', 'tokenMatches', 'hasMessageId', 'messageIdValid', 'error', 'phase', 'path', 'status',
  'actionType', 'publishMessage', 'role1Enabled', 'role1Type', 'role1IdFilled', 'role1MemberFilled', 'role1IdIsConfiguredBase', 'role1IdIsNoticeRole', 'role1MemberIsNoticeMember',
]);

function clean(value) {
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  return String(value)
    .replace(/\/(aluno|professor)\/[A-Za-z0-9_-]+/g, '/$1/[link]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [chave]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .slice(0, 200);
}

// Troca o destino nos testes; por padrão, o console do processo.
let sink = (line) => console.log(line);
function setSink(fn) { sink = fn || ((line) => console.log(line)); }

function trace(event, fields = {}) {
  try {
    const out = { t: new Date().toISOString(), src: 'botghost', event };
    for (const [k, v] of Object.entries(fields)) if (ALLOWED.has(k) && v !== undefined) out[k] = clean(v);
    sink(JSON.stringify(out));
  } catch (_) { /* log nunca derruba o fluxo */ }
}

module.exports = { trace, setSink };
