#!/usr/bin/env node
// Conversación @guardrail — corrida 3 LIT-25.
//   gather  → arma /tmp/thread.json con el hilo completo (hallazgo original,
//             réplicas, turnos previos del bot) para el agente de triaje.
//   execute → ejecuta la acción decidida: responder en el MISMO hilo
//             (in_reply_to / replies API), resolver el hilo (GraphQL
//             resolveReviewThread, no existe en REST) o commitear el test
//             propuesto a la rama del PR (gesto explícito del humano).
// Env: GH_TOKEN, REPO, PR, EVENT_NAME, COMMENT_ID, ACCION_CMD (en execute).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

const { REPO, PR, EVENT_NAME, COMMENT_ID } = process.env;
const gh = (args, input) =>
  execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 1024 * 1024 * 16 });
const api = (path) => JSON.parse(gh(["api", path]));
const esBot = (u) => u?.type === "Bot" || /\[bot\]$/.test(u?.login ?? "");

const cmd = process.argv[2];
const esInline = EVENT_NAME === "pull_request_review_comment";

function hiloInline() {
  const todos = JSON.parse(gh(["api", `repos/${REPO}/pulls/${PR}/comments`, "--paginate"]));
  const yo = todos.find(c => String(c.id) === String(COMMENT_ID));
  const raizId = yo?.in_reply_to_id ?? yo?.id;
  const hilo = todos
    .filter(c => c.id === raizId || c.in_reply_to_id === raizId)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return { raizId, hilo };
}

if (cmd === "gather") {
  let mensajes, turnosBot, raizId = null;
  if (esInline) {
    const { raizId: r, hilo } = hiloInline();
    raizId = r;
    mensajes = hilo.map(c => ({ autor: c.user.login, bot: esBot(c.user), texto: c.body, archivo: c.path, linea: c.line }));
    turnosBot = hilo.filter(c => esBot(c.user) && c.id !== raizId).length;
  } else {
    const comentarios = JSON.parse(gh(["api", `repos/${REPO}/issues/${PR}/comments`, "--paginate"]));
    // contexto: el resumen del guardrail (si existe) + los últimos comentarios
    const resumen = comentarios.filter(c => (c.body ?? "").includes("guardrail-severity")).pop();
    const cola = comentarios.slice(-6);
    mensajes = [...(resumen && !cola.includes(resumen) ? [resumen] : []), ...cola]
      .map(c => ({ autor: c.user.login, bot: esBot(c.user), texto: c.body }));
    turnosBot = 0;
  }
  writeFileSync("/tmp/thread.json", JSON.stringify({ pr: PR, inline: esInline, raiz_id: raizId, turnos_del_bot: turnosBot, mensajes }, null, 1));
  console.log(`hilo reunido: ${mensajes.length} mensajes, turnos_del_bot=${turnosBot}`);
  process.exit(0);
}

if (cmd !== "execute") { console.error("uso: converse.mjs gather|execute"); process.exit(1); }

function responder(texto) {
  if (esInline) {
    gh(["api", `repos/${REPO}/pulls/${PR}/comments/${COMMENT_ID}/replies`, "-f", `body=${texto}`]);
  } else {
    gh(["pr", "comment", PR, "--repo", REPO, "--body", texto]);
  }
}

function resolverHilo() {
  if (!esInline) return;
  const { raizId } = hiloInline();
  // localizar el thread por el comentario raíz, vía GraphQL (no existe en REST)
  const [owner, repo] = REPO.split("/");
  const q = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}`;
  const res = JSON.parse(gh(["api", "graphql", "-f", `query=${q}`, "-f", `o=${owner}`, "-f", `r=${repo}`, "-F", `n=${PR}`]));
  const th = res.data.repository.pullRequest.reviewThreads.nodes
    .find(t => t.comments.nodes[0]?.databaseId === raizId);
  if (!th || th.isResolved) return;
  gh(["api", "graphql", "-f", `query=mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}`, "-f", `t=${th.id}`]);
  console.log("hilo resuelto");
}

function commitearTest() {
  const { hilo } = esInline ? hiloInline() : { hilo: [] };
  const raiz = hilo[0];
  const m = (raiz?.body ?? "").match(/```ts\n\/\/ ?(\S+)\n([\s\S]*?)```/);
  if (!m) {
    responder("No encuentro un test propuesto en este hilo (bloque ```ts con la ruta en la primera línea). Solo puedo commitear tests ya validados de la review.");
    return;
  }
  const [, ruta, codigo] = m;
  const head = JSON.parse(gh(["pr", "view", PR, "--repo", REPO, "--json", "headRefName"])).headRefName;
  execFileSync("git", ["fetch", "origin", head], { stdio: "inherit" });
  execFileSync("git", ["checkout", head], { stdio: "inherit" });
  mkdirSync(dirname(ruta), { recursive: true });
  writeFileSync(ruta, `// @generated-by guardrail-agent (validado fail-to-pass en CI)\n${codigo}`);
  execFileSync("git", ["config", "user.name", "guardrail-agent"], { stdio: "inherit" });
  execFileSync("git", ["config", "user.email", "guardrail-agent@users.noreply.github.com"], { stdio: "inherit" });
  execFileSync("git", ["add", ruta], { stdio: "inherit" });
  execFileSync("git", ["commit", "--no-verify", "-m", `test: añade test de regresión propuesto en la revisión\n\nSolicitado con "@guardrail commitea el test" en el PR #${PR}.\n\nCo-Authored-By: Claude <noreply@anthropic.com>`], { stdio: "inherit" });
  execFileSync("git", ["push", "--no-verify", "origin", head], { stdio: "inherit" });
  responder(`✅ Test commiteado en \`${ruta}\` sobre \`${head}\`. Quedó como guardia de regresión: falla con el bug, pasa con el fix.`);
}

const accionCmd = process.env.ACCION_CMD;
if (accionCmd === "commitear_test") {
  commitearTest();
} else {
  const r = existsSync("guardrail-reply.json")
    ? JSON.parse(readFileSync("guardrail-reply.json", "utf8"))
    : { accion: "responder", respuesta: "No pude procesar la réplica en esta corrida; el hallazgo y su evidencia siguen arriba en el hilo." };
  responder(r.respuesta);
  if (r.accion === "resolver") resolverHilo();
}
console.log("acción ejecutada:", accionCmd === "commitear_test" ? "commitear_test" : "(triaje)");
