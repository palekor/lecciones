/* =====================================================================
   Seguimiento de la ruta (v1.5) — lógica pura, sin DOM ni red.
   Cada estudiante tiene su propia ruta: empieza en su punto de entrada
   (los pasos anteriores quedan exentos) y se puede incluir un paso
   anterior para repaso o quitar uno que no aplique.
   Probado con: node _sistema/tests/core.test.mjs
   ===================================================================== */

/** Presets del punto de entrada (editables en Clases → Ruta y puntos). */
export const DEFAULT_ENTRY_PRESETS = [
  { label: "A1 · desde cero", step: 1 },
  { label: "A2− · básico", step: 6 },
  { label: "A2+ · se defiende", step: 8 },
  { label: "B1− · intermedio bajo", step: 10 },
  { label: "B1+ · intermedio", step: 12 },
  { label: "B2 · intermedio alto", step: 14 },
  { label: "C1 · avanzado", step: 17 }
];

export function entryPresets(settings) {
  const p = settings && Array.isArray(settings.route_entry_presets) ? settings.route_entry_presets : null;
  return p && p.length ? p : DEFAULT_ENTRY_PRESETS;
}

/** Nombre corto del punto de entrada ("B1−", "Desde el paso 7"…). */
export function entryLabel(stu, steps, settings) {
  const first = steps.length ? steps[0].step_no : 1;
  const e = stu.route_entry_step || first;
  const p = entryPresets(settings).find((x) => Number(x.step) === Number(e));
  if (p) return String(p.label).split(" · ")[0];
  return e === first ? "Desde el inicio" : "Desde el paso " + e;
}

/** Pasos (activos, en orden) que forman la ruta de este estudiante. */
export function routeOf(stu, steps) {
  const first = steps.length ? steps[0].step_no : 1;
  const entry = stu.route_entry_step || first;
  const ov = (stu && stu.route_overrides) || {};
  return steps.filter((s) => {
    const o = ov[String(s.step_no)];
    if (o === "in") return true;
    if (o === "out") return false;
    return s.step_no >= entry;
  });
}

export function inRoute(stu, step, steps) {
  return routeOf(stu, steps).some((s) => s.step_no === step.step_no);
}

/**
 * Dónde va y qué le falta.
 * @param stu       { route_entry_step, route_overrides }
 * @param steps     pasos activos ordenados [{ step_no, title, … }]
 * @param prog      { [step_no]: { status, completed_at } }
 * @param itemsBy   { [step_no]: [{ id, text }] }
 * @param doneItems Set de item_id logrados por este estudiante
 */
export function analyze(stu, steps, prog = {}, itemsBy = {}, doneItems = new Set()) {
  const R = routeOf(stu, steps);
  const isDone = (s) => (prog[s.step_no] || {}).status === "completed";
  let furthest = -1;
  R.forEach((s, i) => { if (isDone(s)) furthest = i; });
  const curPos = R.findIndex((s) => !isDone(s));
  const cur = curPos >= 0 ? R[curPos] : null;
  const gaps = [];
  R.forEach((s, i) => {
    if (i > furthest || s === cur) return;
    if (!isDone(s)) gaps.push({ step: s, kind: "step" });
    (itemsBy[s.step_no] || []).forEach((it) => { if (!doneItems.has(it.id)) gaps.push({ step: s, kind: "item", item: it }); });
  });
  const pendingNow = cur ? (itemsBy[cur.step_no] || []).filter((it) => !doneItems.has(it.id)) : [];
  let total = 0, done = 0;
  R.forEach((s) => {
    const its = itemsBy[s.step_no] || [];
    total += 1 + its.length;
    done += (isDone(s) ? 1 : 0) + its.filter((it) => doneItems.has(it.id)).length;
  });
  return {
    route: R, cur, gaps, pendingNow,
    stepsDone: R.filter(isDone).length, stepsTotal: R.length,
    done, total, pct: total ? Math.round((100 * done) / total) : 0,
    exempt: steps.length - R.length
  };
}

/** Matiz estable por persona (para colorear el calendario). */
export function hueOf(id) {
  let h = 0;
  for (const c of String(id || "")) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
