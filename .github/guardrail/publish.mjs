#!/usr/bin/env node
// Publicación determinista — corrida 3 LIT-25.
// Cruza hallazgos filtrados con los veredictos del verificador y publica UNA
// review de GitHub (event: COMMENT, nunca REQUEST_CHANGES) con comentarios
// inline: conventional comment + porqué + evidencia anclada + ```suggestion
// aplicable + test propuesto validado. El modelo nunca postea directo.
// Env: GH_TOKEN, PR, REPO, HEAD_SHA.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const { PR, REPO, HEAD_SHA } = process.env;
const data = JSON.parse(readFileSync("spike-filtered.json", "utf8"));
const verdicts = existsSync("spike-verdicts.json")
  ? (JSON.parse(readFileSync("spike-verdicts.json", "utf8")).veredictos ?? [])
  : [];

const MAX_COMENTARIOS = 5;
const UMBRAL = 0.8;
const SEV = { alta: "High", media: "Medium", baja: "Low" };

// Cruce con el verificador: keep && confidence >= 0.8 se publica.
const publicar = [], retirados = [];
data.publicables.forEach((h, i) => {
  const v = verdicts.find(x => x.indice === i);
  h._gates.verificador = v ?? "sin-veredicto";
  if (v && (!v.keep || (v.confidence ?? 0) < UMBRAL)) retirados.push(h);
  else publicar.push(h);
});
const top = publicar.slice(0, MAX_COMENTARIOS);
const recortados = publicar.slice(MAX_COMENTARIOS);

const fence = "```";
function cuerpo(h) {
  const v = typeof h._gates.verificador === "object" ? h._gates.verificador : null;
  const partes = [];
  partes.push(`**[${SEV[h.severidad] ?? "Low"}]** ${h.label ?? "issue"} (${h.blocking ? "blocking" : "non-blocking"}): ${h.razon}`);
  partes.push("");
  partes.push(`**Por qué:** ${h.contexto ?? ""}`);
  partes.push(`**Evidencia (${h.ancla}):** \`${h.evidencia ?? ""}\``);
  partes.push("");
  partes.push("<details><summary>Razonamiento y verificación</summary>");
  partes.push("");
  partes.push(`- Cita del diff: \`${h.snippet ?? ""}\``);
  if (v) partes.push(`- Verificador independiente: confirmado (confianza ${v.confidence}) — ${v.justificacion ?? ""}`);
  if (h._gates.f2p?.startsWith("F2P")) partes.push("- Test propuesto **validado en CI**: falla sobre HEAD de este PR, pasa con el fix sugerido.");
  else if (h._gates.f2p?.startsWith("F-only")) partes.push("- Test propuesto validado a medias: falla sobre HEAD (no hay suggestion para validar la otra mitad).");
  partes.push("");
  partes.push("</details>");
  if (h.suggestion?.codigo != null) {
    partes.push("");
    partes.push(`${fence}suggestion`);
    partes.push(h.suggestion.codigo.replace(/\n$/, ""));
    partes.push(fence);
  }
  if (h.test_propuesto?.codigo) {
    partes.push("");
    partes.push("<details><summary>🧪 Test de regresión propuesto (no commiteado)</summary>");
    partes.push("");
    partes.push(`${fence}ts`);
    partes.push(h.test_propuesto.codigo.replace(/\n$/, ""));
    partes.push(fence);
    partes.push("");
    partes.push("Para añadirlo a esta rama, responde: `@guardrail commitea el test`.");
    partes.push("</details>");
  }
  partes.push("");
  partes.push("_¿No estás de acuerdo? Responde en este hilo mencionando `@guardrail` y lo discutimos con la evidencia a la mano._");
  return partes.join("\n");
}

const conteo = { high: 0, medium: 0, low: 0 };
for (const h of top) conteo[(SEV[h.severidad] ?? "Low").toLowerCase()]++;

function resumen() {
  const l = [];
  if (!top.length) {
    l.push("🅲 **[Guardrail — revisión anclada]** ✅ Sin hallazgos respaldados por señal de CI: no hay nada accionable que reportar en este PR.");
  } else {
    l.push(`🅲 **[Guardrail — revisión anclada]** ${top.length} hallazgo(s) accionable(s), cada uno respaldado por señal de CI (tsc/biome/vitest).`);
    l.push("");
    l.push("| # | Ubicación | Severidad | Ancla | Fix aplicable | Test validado |");
    l.push("|---|---|---|---|---|---|");
    top.forEach((h, i) => l.push(`| ${i + 1} | \`${h.archivo.split("/").pop()}:${h.linea}\` | ${SEV[h.severidad]} | ${h.ancla} | ${h.suggestion ? "✅ 1 clic" : "—"} | ${h._gates.f2p?.startsWith("F2P") ? "✅ F2P" : h._gates.f2p?.startsWith("F-only") ? "parcial" : "—"} |`));
  }
  const notas = [];
  if (recortados.length) notas.push(`${recortados.length} hallazgo(s) más quedaron fuera por el presupuesto de ${MAX_COMENTARIOS} comentarios (ver artifact).`);
  if (retirados.length) notas.push(`${retirados.length} hallazgo(s) del revisor fueron retirados por el verificador independiente.`);
  if (data.descartados.length) notas.push(`${data.descartados.length} observación(es) sin ancla externa no se publicaron (política: sin evidencia no se opina).`);
  if (notas.length) { l.push(""); notas.forEach(n => l.push(`> ${n}`)); }
  l.push("");
  l.push(`<!-- guardrail-severity: ${JSON.stringify(conteo)} -->`);
  return l.join("\n");
}

const review = {
  commit_id: HEAD_SHA,
  event: "COMMENT",
  body: resumen(),
  comments: top.map(h => {
    const c = { path: h.archivo, line: h.linea, side: "RIGHT", body: cuerpo(h) };
    if (h.suggestion && h.suggestion.desde != null && h.suggestion.hasta != null && h.suggestion.hasta > h.suggestion.desde) {
      c.line = h.suggestion.hasta; c.start_line = h.suggestion.desde; c.start_side = "RIGHT";
    } else if (h.suggestion?.desde != null) {
      c.line = h.suggestion.hasta ?? h.suggestion.desde;
    }
    return c;
  }),
};

writeFileSync("/tmp/review.json", JSON.stringify(review, null, 1));
try {
  execFileSync("gh", ["api", `repos/${REPO}/pulls/${PR}/reviews`, "--input", "/tmp/review.json"], { stdio: "pipe" });
  console.log(`review publicada: ${top.length} comentario(s) inline`);
} catch (e) {
  // La review es atómica: un comment inválido tumba todo con 422. Fallback: el
  // resumen + hallazgos como comentario plano para no perder la corrida.
  console.error("review inline falló, degradando a comentario plano:", e.stderr?.toString().slice(0, 500));
  const cuerpoPlano = resumen() + "\n\n---\n" + top.map(h => `**${h.archivo}:${h.linea}** — ${cuerpo(h)}`).join("\n\n---\n");
  writeFileSync("/tmp/fallback.md", cuerpoPlano);
  execFileSync("gh", ["pr", "comment", PR, "--repo", REPO, "--body-file", "/tmp/fallback.md"], { stdio: "inherit" });
}

// Artifact final para el scoring: lo publicado es la verdad de la variante C.
writeFileSync("spike-final.json", JSON.stringify({
  variante: "C",
  hallazgos: top,
  recortados, retirados,
  descartados_filtro: data.descartados,
  resumen_severidad: conteo,
}, null, 1));
