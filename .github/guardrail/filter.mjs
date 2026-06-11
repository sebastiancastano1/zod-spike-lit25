#!/usr/bin/env node
// Filtro determinista (capa 1 del verificador, sin tokens) — corrida 3 LIT-25.
// Descarta hallazgos: (a) sin ancla externa real, (b) cuya línea no cae en el
// diff (lado RIGHT), (c) cuyo snippet citado no existe en el diff, (d) con
// confianza < 0.7. Lo descartado se conserva en el JSON para auditar recall.
// Uso: node filter.mjs <pr.diff> <spike-findings.json> <salida.json>
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const [diffPath, inPath, outPath] = process.argv.slice(2);
const diff = readFileSync(diffPath, "utf8");
const findings = existsSync(inPath)
  ? (JSON.parse(readFileSync(inPath, "utf8")).hallazgos ?? [])
  : [];

// Mapa archivo -> Set de líneas visibles en el lado RIGHT del diff.
const rightLines = new Map();
let file = null, right = 0;
for (const ln of diff.split("\n")) {
  const mFile = ln.match(/^\+\+\+ b\/(.+)$/);
  if (mFile) { file = mFile[1]; if (!rightLines.has(file)) rightLines.set(file, new Set()); continue; }
  const mHunk = ln.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
  if (mHunk) { right = parseInt(mHunk[1], 10); continue; }
  if (!file) continue;
  if (ln.startsWith("+")) { rightLines.get(file).add(right); right++; }
  else if (ln.startsWith("-")) { /* lado LEFT, no avanza right */ }
  else if (!ln.startsWith("\\")) { rightLines.get(file).add(right); right++; }
}

const norm = s => (s ?? "").replace(/\s+/g, " ").trim();
const diffNorm = norm(diff);
const ANCLAS = /^(test|tsc|biome)/;

const publicables = [], descartados = [];
for (const h of findings) {
  const motivos = [];
  if (!ANCLAS.test(h.ancla ?? "")) motivos.push("sin ancla externa (test/tsc/biome)");
  const lines = [...rightLines.entries()].find(([f]) => f === h.archivo || f.endsWith("/" + h.archivo) || (h.archivo ?? "").endsWith("/" + f))?.[1];
  if (!lines) motivos.push("archivo no está en el diff");
  else if (!lines.has(h.linea)) motivos.push(`línea ${h.linea} no está en el lado RIGHT del diff`);
  if (h.snippet && !diffNorm.includes(norm(h.snippet))) motivos.push("snippet citado no existe en el diff");
  if ((h.confianza ?? 1) < 0.7) motivos.push("confianza < 0.7");
  // suggestion solo es aplicable si TODO su rango cae en el diff; si no, se degrada
  // a explicación (no se descarta el hallazgo).
  if (h.suggestion && lines) {
    const { desde = h.linea, hasta = h.linea } = h.suggestion;
    let ok = hasta >= desde;
    for (let l = desde; l <= hasta; l++) if (!lines.has(l)) ok = false;
    if (!ok) { h._suggestion_degradada = h.suggestion; delete h.suggestion; }
  }
  if (motivos.length) descartados.push({ ...h, _gates: { filtro: motivos } });
  else publicables.push({ ...h, _gates: { filtro: "ok" } });
}

writeFileSync(outPath, JSON.stringify({ variante: "C", publicables, descartados }, null, 1));
console.log(`filtro: ${publicables.length} publicables, ${descartados.length} descartados`);
for (const d of descartados) console.log(`  - ${d.archivo}:${d.linea} -> ${d._gates.filtro.join("; ")}`);
