#!/usr/bin/env node
// Gate F2P (fail-to-pass) — corrida 3 LIT-25.
// Por cada hallazgo con test_propuesto:
//   F: el test debe FALLAR sobre HEAD del PR (captura el bug; si pasa, asierta
//      el comportamiento buggy o no cubre nada → se descarta el test).
//   P: si el hallazgo trae suggestion, se aplica y el test debe PASAR (valida
//      fix y test a la vez, sin filtrar el gold set al workflow).
// Solo los tests validados se publican. Muta el JSON en sitio (_gates.f2p).
// Uso: node f2p.mjs <spike-filtered.json>
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";

const [inPath] = process.argv.slice(2);
const data = JSON.parse(readFileSync(inPath, "utf8"));

function pkgDir(p) {
  let d = dirname(p);
  while (d !== "." && d !== "/") {
    if (existsSync(join(d, "package.json"))) return d;
    d = dirname(d);
  }
  return ".";
}
function runVitest(pkg, rel) {
  // exit 0 = pasa, distinto de 0 = falla; null = error de infraestructura
  try {
    execSync(`npx vitest run "${rel}"`, { cwd: pkg, stdio: "pipe", timeout: 240000 });
    return "pasa";
  } catch (e) {
    if (e.status != null) return "falla";
    return null;
  }
}
function applySuggestion(h) {
  const { desde = h.linea, hasta = h.linea, codigo = "" } = h.suggestion;
  const lines = readFileSync(h.archivo, "utf8").split("\n");
  lines.splice(desde - 1, hasta - desde + 1, ...codigo.replace(/\n$/, "").split("\n"));
  writeFileSync(h.archivo, lines.join("\n"));
}

let i = 0;
for (const h of data.publicables) {
  i++;
  if (!h.test_propuesto?.codigo) { h._gates.f2p = "sin-test"; continue; }
  const ruta = h.test_propuesto.ruta ?? "";
  const dir = existsSync(dirname(ruta)) ? dirname(ruta) : dirname(h.archivo);
  const testFile = join(dir, `__guardrail_proposed_${i}.test.ts`);
  const pkg = pkgDir(testFile);
  const rel = testFile.slice(pkg.length + 1);
  writeFileSync(testFile, `// @generated-by guardrail-agent (propuesto, no commiteado)\n${h.test_propuesto.codigo}`);
  try {
    const enHead = runVitest(pkg, rel);
    if (enHead === null) { h._gates.f2p = "error-infra"; delete h.test_propuesto; continue; }
    if (enHead === "pasa") { h._gates.f2p = "descartado: el test pasa sobre HEAD (no captura el bug)"; delete h.test_propuesto; continue; }
    if (!h.suggestion) { h._gates.f2p = "F-only: falla sobre HEAD (sin suggestion para la mitad P)"; continue; }
    applySuggestion(h);
    const conFix = runVitest(pkg, rel);
    execSync(`git checkout -- "${h.archivo}"`, { stdio: "pipe" });
    if (conFix === "pasa") h._gates.f2p = "F2P: falla sobre HEAD, pasa con la suggestion aplicada";
    else { h._gates.f2p = "descartado: no pasa ni con la suggestion aplicada"; delete h.test_propuesto; h._suggestion_sospechosa = true; }
  } finally {
    rmSync(testFile, { force: true });
    try { execSync(`git checkout -- "${h.archivo}"`, { stdio: "pipe" }); } catch {}
  }
}

writeFileSync(inPath, JSON.stringify(data, null, 1));
for (const h of data.publicables) console.log(`f2p ${h.archivo}:${h.linea} -> ${h._gates.f2p}`);
