/* =====================================================================
   Servidor dos tickets da Noronha Roleplay (Cloudflare Worker + KV)
   Veja o passo a passo no arquivo LEIA-ME.md.

   Variáveis (Settings > Variables do Worker):
     GUILD_ID         ID do servidor Discord da Noronha
     CLIENT_ID        Client ID do aplicativo no Discord Developer Portal
     STAFF_ROLE_IDS   (opcional) cargos de staff, separados por vírgula. Padrão: 1401059059486167182
     PLAYER_ROLE_IDS  (opcional) cargos de jogador, separados por vírgula. Padrão: 1401568949547569306
     ALLOWED_ORIGIN   Endereço do seu site SEM caminho, ex.: https://seuusuario.github.io
     WEBHOOK_URL      (opcional) webhook do canal da staff para avisar novos tickets
     PING_ROLE_ID     (opcional) cargo que será marcado no aviso
     SITE_URL         (opcional) endereço completo do site, para o link no aviso
   Binding de KV: nome TICKETS
   ===================================================================== */

const DISCORD = "https://discord.com/api/v10";
const TIPOS = ["suporte", "denuncia", "bug", "revisao"];
const NOMES = { suporte: "Suporte", denuncia: "Denúncia", bug: "Bug", revisao: "Revisão de punição" };
const STATUS = ["aberto", "atendendo", "fechado"];
const STAFF_PADRAO = "1401059059486167182";   // cargo STAFF: atende tickets
const JOGADOR_PADRAO = "1401568949547569306"; // cargo JOGADOR: abre tickets e vê os próprios

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      const parts = new URL(req.url).pathname.split("/").filter(Boolean); // api / tickets / id / acao
      if (parts[0] !== "api" || parts[1] !== "tickets") throw new HttpError(404, "Rota não encontrada.");
      const me = await autenticar(req, env);
      const [, , id, acao] = parts;
      const mine = new URL(req.url).searchParams.get("mine") === "1";
      let out;
      if (!id && req.method === "GET") out = await listar(env, me, mine);
      else if (!id && req.method === "POST") out = await criar(env, me, await corpo(req));
      else if (id && !acao && req.method === "GET") out = await obter(env, me, id);
      else if (id && acao === "reply" && req.method === "POST") out = await responder(env, me, id, await corpo(req));
      else if (id && acao === "status" && req.method === "POST") out = await mudarStatus(env, me, id, await corpo(req));
      else throw new HttpError(404, "Rota não encontrada.");
      return json(out, 200, cors);
    } catch (e) {
      return json({ erro: e.message || "Erro interno." }, e.status || 500, cors);
    }
  }
};

const json = (data, status, cors) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

async function corpo(req) {
  try { return await req.json(); } catch { throw new HttpError(400, "Pedido inválido."); }
}

/* Confere o token do Discord, se a pessoa está no servidor e se tem cargo de staff */
async function autenticar(req, env) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "Faça login com o Discord.");
  const h = { Authorization: "Bearer " + token };
  const [a, m] = await Promise.all([
    fetch(DISCORD + "/oauth2/@me", { headers: h }),
    fetch(`${DISCORD}/users/@me/guilds/${env.GUILD_ID}/member`, { headers: h })
  ]);
  if (!a.ok) throw new HttpError(401, "Sessão expirada. Conecte com o Discord de novo.");
  const info = await a.json();
  if (env.CLIENT_ID && info.application?.id !== env.CLIENT_ID) throw new HttpError(401, "Token de outro aplicativo.");
  if (!m.ok) throw new HttpError(403, "Você precisa estar no Discord da cidade.");
  const mem = await m.json();
  const u = info.user;
  const lista = (v, padrao) => (v || padrao).split(",").map(s => s.trim()).filter(Boolean);
  const roles = mem.roles || [];
  const staff = roles.some(r => lista(env.STAFF_ROLE_IDS, STAFF_PADRAO).includes(r));
  const jogador = roles.some(r => lista(env.PLAYER_ROLE_IDS, JOGADOR_PADRAO).includes(r));
  if (!staff && !jogador) throw new HttpError(403, "Você precisa do cargo de jogador no Discord da cidade.");
  return { id: u.id, nome: mem.nick || u.global_name || u.username, avatar: u.avatar, staff };
}

const chave = id => "t:" + String(id).padStart(6, "0");
const idValido = id => /^\d{1,9}$/.test(id);

async function carregar(env, id) {
  if (!idValido(id)) throw new HttpError(404, "Ticket não encontrado.");
  const t = await env.TICKETS.get(chave(id), "json");
  if (!t) throw new HttpError(404, "Ticket não encontrado.");
  return t;
}

/* Salva o ticket e atualiza o índice usado nas listas */
async function salvar(env, t) {
  await env.TICKETS.put(chave(t.id), JSON.stringify(t));
  const all = (await env.TICKETS.get("all", "json")) || [];
  const s = {
    id: t.id, tipo: t.tipo, titulo: t.titulo, status: t.status, autor: t.autor,
    atendente: t.atendente, criado: t.criado, atualizado: t.atualizado, respostas: t.mensagens.length
  };
  const i = all.findIndex(x => x.id === t.id);
  if (i >= 0) all[i] = s; else all.push(s);
  await env.TICKETS.put("all", JSON.stringify(all.slice(-2000)));
}

async function listar(env, me, mine) {
  const all = (await env.TICKETS.get("all", "json")) || [];
  if (mine) return all.filter(x => x.autor.id === me.id).reverse();
  if (!me.staff) throw new HttpError(403, "Apenas a staff pode ver todos os tickets.");
  return all.slice().reverse();
}

async function obter(env, me, id) {
  const t = await carregar(env, id);
  if (!me.staff && t.autor.id !== me.id) throw new HttpError(403, "Sem permissão para ver este ticket.");
  return t;
}

async function criar(env, me, d) {
  if (!TIPOS.includes(d.tipo)) throw new HttpError(400, "Tipo inválido.");
  const titulo = String(d.titulo || "").trim().slice(0, 120);
  const descricao = String(d.descricao || "").trim().slice(0, 4000);
  const ids = String(d.ids || "").trim().slice(0, 120);
  if (titulo.length < 3) throw new HttpError(400, "Escreva um título para o ticket.");
  if (descricao.length < 15) throw new HttpError(400, "Conte o que aconteceu com pelo menos 15 caracteres.");

  const all = (await env.TICKETS.get("all", "json")) || [];
  const aberto = all.find(x => x.autor.id === me.id && x.status !== "fechado");
  if (aberto) throw new HttpError(409, `Você já tem um ticket aberto (#${aberto.id}). Aguarde o atendimento ou feche-o antes de abrir outro.`);

  const n = ((await env.TICKETS.get("counter", "json")) || 0) + 1;
  await env.TICKETS.put("counter", JSON.stringify(n));
  const agora = Date.now();
  const t = {
    id: String(n), tipo: d.tipo, titulo, ids, descricao,
    autor: { id: me.id, nome: me.nome, avatar: me.avatar },
    status: "aberto", atendente: null, criado: agora, atualizado: agora, mensagens: []
  };
  await salvar(env, t);
  try { await avisarDiscord(env, t); } catch { /* o aviso é opcional */ }
  return t;
}

async function responder(env, me, id, d) {
  const t = await carregar(env, id);
  if (!me.staff && t.autor.id !== me.id) throw new HttpError(403, "Sem permissão.");
  if (t.status === "fechado") throw new HttpError(409, "Este ticket está fechado.");
  const texto = String(d.texto || "").trim().slice(0, 2000);
  if (!texto) throw new HttpError(400, "Escreva uma mensagem.");
  t.mensagens.push({ autor: { id: me.id, nome: me.nome, avatar: me.avatar, staff: me.staff }, texto, quando: Date.now() });
  if (me.staff && t.status === "aberto") { t.status = "atendendo"; t.atendente = { id: me.id, nome: me.nome }; }
  t.atualizado = Date.now();
  await salvar(env, t);
  return t;
}

async function mudarStatus(env, me, id, d) {
  const t = await carregar(env, id);
  const status = d.status;
  if (!STATUS.includes(status)) throw new HttpError(400, "Status inválido.");
  if (!me.staff && (t.autor.id !== me.id || status !== "fechado")) throw new HttpError(403, "Sem permissão.");
  t.status = status;
  if (status === "atendendo") t.atendente = { id: me.id, nome: me.nome };
  if (status === "aberto") t.atendente = null;
  const texto = status === "fechado" ? `${me.nome} fechou o ticket.`
    : status === "atendendo" ? `${me.nome} assumiu o atendimento.` : `${me.nome} reabriu o ticket.`;
  t.mensagens.push({ sistema: true, texto, quando: Date.now() });
  t.atualizado = Date.now();
  await salvar(env, t);
  return t;
}

async function avisarDiscord(env, t) {
  if (!env.WEBHOOK_URL) return;
  const cargo = env.PING_ROLE_ID;
  const body = {
    content: cargo ? `<@&${cargo}>` : "",
    allowed_mentions: { parse: [], roles: cargo ? [cargo] : [] },
    embeds: [{
      title: `Novo ticket #${t.id}: ${NOMES[t.tipo]}`.slice(0, 250),
      description: t.titulo.slice(0, 300),
      url: env.SITE_URL ? `${env.SITE_URL.replace(/\/$/, "")}/#/admin/${t.id}` : undefined,
      color: 0xff5fa8,
      fields: [
        { name: "Aberto por", value: t.autor.nome.slice(0, 100) || "-", inline: true },
        ...(t.ids ? [{ name: "IDs", value: t.ids.slice(0, 100), inline: true }] : [])
      ],
      footer: { text: "Atenda pelo painel staff do site" }
    }]
  };
  await fetch(env.WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
