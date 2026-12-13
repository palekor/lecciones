/* =====================================================================
   Clases (v1.5) — calendario interactivo de clases y seguimiento de la ruta.
   · Calendario Semana / Mes / Día: quién tiene clase, qué le toca y su %.
   · Toca un espacio vacío para agendar; arrastra una clase para moverla.
   · Horarios semanales: generan sesiones reales en la Agenda (8 semanas
     adelante, se renuevan solas) sin llenar Mensajes de confirmaciones.
   · Seguimiento: punto de entrada por nivel, checklist con puntos por paso,
     lo que le falta de lo ya visto y notas de cada clase.
   ===================================================================== */
import { q, rpc } from "../../api.js";
import { label } from "../../i18n.js";
import { CHANNELS, dayKey, zonedLocalToISO, isoToZonedLocal, waLink } from "../../core.js";
import { $, $$, html, raw, mount, toast } from "../../ui.js";
import { S, d, tm, relative } from "../state.js";
import { badge, openDialog, confirmDialog, userError, selectOptions, studentPicker, apiErrorText, safeTerm } from "../widgets.js";
import { bookingDialog, bookingAction } from "../forms.js";
import { analyze, routeOf, entryPresets, entryLabel, hueOf } from "../tracking.js";

const DOW = ["", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado", "Domingo"];
const DOW1 = ["", "L", "M", "X", "J", "V", "S", "D"];
const DOW3 = ["", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const QUICK_TIMES = ["06:00", "07:00", "08:00", "09:00", "12:00", "17:00", "18:00", "19:00", "20:00", "21:00"];
const DURATIONS = [30, 45, 60, 90, 120];
const HOUR_PX = 60;
const ACTIVE = ["requested", "confirmed"];

/* ---------- fechas (claves YYYY-MM-DD en la zona del negocio) ---------- */
const pad = (n) => String(n).padStart(2, "0");
const parts = (k) => k.split("-").map(Number);
function addDays(k, n) { const [y, m, dd] = parts(k); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); }
function isoDow(k) { const [y, m, dd] = parts(k); return ((new Date(Date.UTC(y, m - 1, dd)).getUTCDay() + 6) % 7) + 1; }
const mondayOf = (k) => addDays(k, 1 - isoDow(k));
const todayKey = () => dayKey(new Date().toISOString(), S.tz);
const hm = (iso) => isoToZonedLocal(iso, S.tz).slice(11, 16);
const minsOf = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const timeOf = (mins) => pad(Math.floor(mins / 60) % 24) + ":" + pad(mins % 60);
const dur = (b) => Math.round((new Date(b.ends_at) - new Date(b.starts_at)) / 60000);
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
/** Contenedor nuevo (sin manejadores acumulados) en el mismo lugar. */
function freshen(node) { const n = node.cloneNode(false); node.replaceWith(n); return n; }
function niceDay(k, opts = { weekday: "long", day: "numeric", month: "long" }) {
  const [y, m, dd] = parts(k);
  return new Intl.DateTimeFormat("es", { ...opts, timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, dd, 12)));
}
const first = (n) => String(n || "").split(" ")[0];
const isNarrow = () => window.matchMedia("(max-width: 900px)").matches;

export async function render(el, params, ctx) {
  const st = {
    tab: params.t || "cal",
    mode: params.v || (isNarrow() ? "day" : "week"),
    anchor: /^\d{4}-\d{2}-\d{2}$/.test(params.d || "") ? params.d : todayKey(),
    q: "", segFilter: "all", segSort: "away"
  };
  const D = { students: [], byId: {}, prog: {}, items: [], itemsBy: {}, itemDone: {}, schedules: [], recent: [], notes: {}, range: [], schemaOld: false };
  const B = () => $("#cl-body", el);
  const steps = () => S.steps.filter((s) => s.active).sort((a, b) => a.step_no - b.step_no);
  const stepTitle = (no) => { const s = S.steps.find((x) => x.step_no === Number(no)); return s ? s.title : "Paso " + no; };

  /* ================= datos ================= */
  async function loadTracking() {
    const students = await q((c) => c.from("sms_students_v")
      .select("id,full_name,whatsapp,email,status,plan_name,level_initial,level_current,route_entry_step,route_overrides,plan_ends_at,plan_renews_at,teacher_notes")
      .in("status", ["active", "paused"]).is("anonymized_at", null).order("full_name").limit(1000));
    D.students = students;
    D.byId = Object.fromEntries(students.map((s) => [s.id, s]));
    const ids = students.map((s) => s.id);
    const none = ["00000000-0000-0000-0000-000000000000"];
    const since = new Date(Date.now() - 200 * 86400000).toISOString();
    const [prog, items, done, scheds, recent, notes] = await Promise.all([
      q((c) => c.from("sms_progress").select("student_id,step_no,status,completed_at").in("student_id", ids.length ? ids : none).limit(10000)),
      q((c) => c.from("sms_step_items").select("*").eq("active", true).order("step_no").order("sort").order("created_at")),
      q((c) => c.from("sms_item_progress").select("student_id,item_id,done_at").in("student_id", ids.length ? ids : none).limit(20000)),
      q((c) => c.from("sms_class_schedules").select("*").eq("active", true).order("weekday").order("start_time")),
      q((c) => c.from("sms_bookings").select("id,student_id,starts_at,ends_at,status,schedule_id").in("student_id", ids.length ? ids : none)
        .gte("starts_at", since).not("status", "in", "(cancelled,rejected)").order("starts_at").limit(10000)),
      q((c) => c.from("sms_class_notes").select("*").in("student_id", ids.length ? ids : none).limit(10000))
    ]);
    D.prog = {};
    prog.forEach((p) => { (D.prog[p.student_id] = D.prog[p.student_id] || {})[p.step_no] = p; });
    D.items = items;
    D.itemsBy = {};
    items.forEach((it) => { (D.itemsBy[it.step_no] = D.itemsBy[it.step_no] || []).push(it); });
    D.itemDone = {};
    done.forEach((x) => { (D.itemDone[x.student_id] = D.itemDone[x.student_id] || new Map()).set(x.item_id, x.done_at); });
    D.schedules = scheds;
    D.recent = recent;
    D.notes = Object.fromEntries(notes.map((n) => [n.booking_id, n]));
  }
  function rangeBounds() {
    if (st.mode === "month") {
      const [y, m] = parts(st.anchor);
      const firstDay = `${y}-${pad(m)}-01`;
      const from = mondayOf(firstDay);
      return { from, to: addDays(from, 42) };
    }
    if (st.mode === "day" && !isNarrow()) return { from: st.anchor, to: addDays(st.anchor, 1) };
    const from = mondayOf(st.anchor);
    return { from, to: addDays(from, 7) };
  }
  async function loadRange() {
    const { from, to } = rangeBounds();
    D.range = await q((c) => c.from("sms_bookings_v").select("*")
      .gte("starts_at", zonedLocalToISO(from + "T00:00", S.tz)).lt("starts_at", zonedLocalToISO(to + "T00:00", S.tz))
      .not("status", "in", "(cancelled,rejected)").order("starts_at").limit(1000));
    const missing = D.range.filter((b) => !D.notes[b.id]).map((b) => b.id);
    if (missing.length) {
      const n = await q((c) => c.from("sms_class_notes").select("*").in("booking_id", missing)).catch(() => []);
      n.forEach((x) => { D.notes[x.booking_id] = x; });
    }
  }
  const info = (sid) => {
    const stu = D.byId[sid];
    if (!stu) return null;
    const doneMap = D.itemDone[sid] || new Map();
    const a = analyze(stu, steps(), D.prog[sid] || {}, D.itemsBy, new Set(doneMap.keys()));
    const mine = D.recent.filter((b) => b.student_id === sid);
    const now = Date.now();
    const past = mine.filter((b) => new Date(b.starts_at) <= now);
    a.lastClass = [...past].reverse().find((b) => b.status === "completed") || null;
    a.lastAny = past[past.length - 1] || null;
    a.next = mine.find((b) => new Date(b.starts_at) > now && ACTIVE.includes(b.status)) || null;
    a.days = a.lastClass ? daysBetween(dayKey(a.lastClass.starts_at, S.tz), todayKey()) : null;
    let miss = 0;
    for (const b of [...past].reverse()) { if (b.status === "completed") break; if (b.status === "no_show") miss++; }
    a.missesInRow = miss;
    a.schedules = D.schedules.filter((x) => x.student_id === sid);
    a.entry = entryLabel(stu, steps(), S.settings);
    return a;
  };
  async function refresh({ tracking = true } = {}) {
    try {
      if (tracking) await loadTracking();
      await loadRange();
    } catch (e) { toast(apiErrorText(e), "err", 6000); }
    if (!ctx.isCurrent()) return;
    paint();
  }

  /* ================= estructura ================= */
  function setHash() {
    const p = new URLSearchParams();
    if (st.tab !== "cal") p.set("t", st.tab);
    if (st.tab === "cal") { p.set("v", st.mode); if (st.anchor !== todayKey()) p.set("d", st.anchor); }
    const h = "#/clases" + (p.toString() ? "?" + p : "");
    if (location.hash !== h) history.replaceState(null, "", h);
  }

  function paint() {
    setHash();
    if (D.schemaOld) {
      mount(el, html`<div class="empty-state"><b>Falta actualizar la base de datos (v1.5).</b>
        El calendario de clases necesita que ejecutes de nuevo <code>001_sistema_estudiantes.sql</code> en Supabase (SQL Editor → pegar → «Run without RLS»). No borra nada.
        <p><a class="btn btn-soft btn-sm" href="https://supabase.com/dashboard/project/bbrdmddytqvwpbuuaqsc/sql/new" target="_blank" rel="noopener">Abrir SQL Editor</a></p></div>`);
      return;
    }
    mount(el, html`
      <div class="toolbar cl-top">
        <div class="filters" role="tablist" aria-label="Sección" style="margin:0">
          ${[["cal", "Calendario"], ["seg", "Seguimiento"], ["ruta", "Ruta y puntos"]].map(([k, t]) =>
            html`<button class="filter-chip" type="button" role="tab" data-tab="${k}" aria-pressed="${st.tab === k}">${t}</button>`)}
        </div>
        <span style="flex:1"></span>
        <button class="btn btn-primary" type="button" data-new>+ Agendar clases</button>
      </div>
      <div id="cl-body"></div>`);
    const body = $("#cl-body", el);
    if (st.tab === "seg") return paintSeg(body);
    if (st.tab === "ruta") return paintRuta(B());
    return paintCal(body);
  }

  /* ================= CALENDARIO ================= */
  function title() {
    if (st.mode === "month") { const [y, m] = parts(st.anchor); return `${MONTHS[m - 1]} ${y}`; }
    if (st.mode === "day") return niceDay(st.anchor);
    const a = mondayOf(st.anchor), b = addDays(a, 6);
    const [, m1, d1] = parts(a), [y2, m2, d2] = parts(b);
    return m1 === m2 ? `${d1}–${d2} de ${MONTHS[m2 - 1]} ${y2}` : `${d1} ${MONTHS[m1 - 1].slice(0, 3)} – ${d2} ${MONTHS[m2 - 1].slice(0, 3)} ${y2}`;
  }

  function paintCal(body) {
    body = freshen(body);
    const today = todayKey();
    const total = D.range.length, doneN = D.range.filter((b) => b.status === "completed").length;
    const missN = D.range.filter((b) => b.status === "no_show").length;
    const unl = D.range.filter((b) => b.status === "confirmed" && new Date(b.ends_at) < new Date()).length;
    mount(body, html`
      <div class="toolbar cl-nav">
        <button class="btn btn-soft btn-sm" type="button" data-step="-1" aria-label="Anterior">◀</button>
        <button class="btn btn-soft btn-sm" type="button" data-step="1" aria-label="Siguiente">▶</button>
        <button class="btn btn-soft btn-sm" type="button" data-today>Hoy</button>
        <h2 class="cl-title">${title()}</h2>
        <span style="flex:1"></span>
        <div class="filters" role="group" aria-label="Vista" style="margin:0">
          ${[["day", "Día"], ["week", "Semana"], ["month", "Mes"]].map(([k, t]) =>
            html`<button class="filter-chip" type="button" data-mode="${k}" aria-pressed="${st.mode === k}">${t}</button>`)}
        </div>
      </div>
      <div class="cl-stats">
        <span><b>${total}</b> clases</span><span class="ok"><b>${doneN}</b> realizadas</span>
        <span class="bad"><b>${missN}</b> no asistió</span>
        ${unl ? html`<span class="warn"><b>${unl}</b> sin marcar</span>` : ""}
        <span class="muted small hint">Toca un espacio vacío para agendar · arrastra una clase para moverla</span>
      </div>
      <div id="cal"></div>`);
    const cal = $("#cal", body);
    if (st.mode === "month") return paintMonth(cal, today);
    if (st.mode === "week" && !isNarrow()) return paintWeekGrid(cal, today, mondayOf(st.anchor), 7);
    if (st.mode === "day" && !isNarrow()) return paintWeekGrid(cal, today, st.anchor, 1);
    return paintAgenda(cal, today);
  }

  /* ---- bloque de una clase ---- */
  function chipInfo(b) {
    const a = info(b.student_id);
    const n = D.notes[b.id];
    const stepNo = n && n.step_no ? n.step_no : a && a.cur ? a.cur.step_no : null;
    return { a, n, stepNo };
  }
  function movable(b) { return ACTIVE.includes(b.status) && new Date(b.starts_at) > new Date(); }

  function paintWeekGrid(cal, today, startKey, ndays) {
    const days = [...Array(ndays)].map((_, i) => addDays(startKey, i));
    const mins = D.range.flatMap((b) => [minsOf(hm(b.starts_at)), minsOf(hm(b.starts_at)) + dur(b)]);
    let h0 = 7, h1 = 21;
    if (mins.length) { h0 = Math.min(h0, Math.floor(Math.min(...mins) / 60)); h1 = Math.max(h1, Math.ceil(Math.max(...mins) / 60)); }
    h1 = Math.min(24, Math.max(h1, h0 + 6));
    const nowK = today, nowM = minsOf(hm(new Date().toISOString()));
    mount(cal, html`
      <div class="cw" style="--cols:${ndays};--hpx:${HOUR_PX}px" data-h0="${h0}" data-h1="${h1}">
        <div class="cw-head">
          <span></span>
          ${days.map((k) => {
            const items = D.range.filter((b) => dayKey(b.starts_at, S.tz) === k);
            return html`<button type="button" class="cw-dh ${k === today ? "today" : ""}" data-goday="${k}">
              <span>${DOW3[isoDow(k)]}</span><b>${parts(k)[2]}</b>
              <i>${items.length ? items.length + (items.length === 1 ? " clase" : " clases") : ""}</i></button>`;
          })}
        </div>
        <div class="cw-body" style="height:${(h1 - h0) * HOUR_PX}px">
          <div class="cw-times">${[...Array(h1 - h0)].map((_, i) => html`<span style="top:${i * HOUR_PX}px">${pad(h0 + i)}:00</span>`)}</div>
          ${days.map((k) => html`<div class="cw-col ${k === today ? "today" : ""} ${k < today ? "past" : ""}" data-day="${k}">
            ${k === nowK && nowM >= h0 * 60 && nowM <= h1 * 60 ? html`<div class="cw-now" style="top:${((nowM - h0 * 60) / 60) * HOUR_PX}px"></div>` : ""}
            ${D.range.filter((b) => dayKey(b.starts_at, S.tz) === k).map((b) => {
              const { a, stepNo } = chipInfo(b);
              const top = ((minsOf(hm(b.starts_at)) - h0 * 60) / 60) * HOUR_PX;
              const h = Math.max(22, (dur(b) / 60) * HOUR_PX - 2);
              return html`<button type="button" class="cb s-${b.status} ${h < 44 ? "compact" : ""} ${movable(b) ? "movable" : ""}" data-bk="${b.id}"
                style="top:${top}px;height:${h}px;--hue:${hueOf(b.student_id)}" title="${b.full_name} · ${hm(b.starts_at)}">
                <span class="cb-t">${hm(b.starts_at)}${b.schedule_id ? " ↻" : ""}</span>
                <span class="cb-n">${h >= 50 ? b.full_name : first(b.full_name)}</span>
                ${a ? html`<span class="cb-p">${a.pct}%</span>` : ""}
                ${h >= 50 && stepNo ? html`<span class="cb-s">Paso ${stepNo} · ${stepTitle(stepNo)}</span>` : ""}
              </button>`;
            })}
          </div>`)}
          <div class="cw-ghost" hidden></div>
        </div>
      </div>`);
    bindGrid(cal, h0);
  }

  /* ---- interacción del calendario semanal: tocar para agendar, arrastrar para mover ---- */
  function bindGrid(cal, h0) {
    const bodyEl = $(".cw-body", cal), ghost = $(".cw-ghost", cal);
    const cols = $$(".cw-col", cal);
    const at = (x, y) => {
      const col = cols.find((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; });
      if (!col) return null;
      const r = col.getBoundingClientRect();
      const m = h0 * 60 + Math.max(0, ((y - r.top) / HOUR_PX) * 60);
      return { col, day: col.dataset.day, mins: m };
    };
    let drag = null;
    bodyEl.addEventListener("pointermove", (e) => {
      if (drag) return onDrag(e);
      if (e.pointerType !== "mouse" || e.target.closest(".cb")) { ghost.hidden = true; return; }
      const p = at(e.clientX, e.clientY);
      if (!p) { ghost.hidden = true; return; }
      const snap = Math.floor(p.mins / 30) * 30;
      const r = p.col.getBoundingClientRect(), br = bodyEl.getBoundingClientRect();
      ghost.hidden = false;
      ghost.style.cssText = `left:${r.left - br.left}px;width:${r.width}px;top:${((snap - h0 * 60) / 60) * HOUR_PX}px;height:${HOUR_PX}px`;
      ghost.textContent = "+ " + timeOf(snap);
    });
    bodyEl.addEventListener("pointerleave", () => { ghost.hidden = true; });
    bodyEl.addEventListener("click", (e) => {
      if (e.target.closest(".cb")) return;
      const p = at(e.clientX, e.clientY);
      if (!p) return;
      const snap = Math.floor(p.mins / 30) * 30;
      newClassDialog({ date: p.day, time: timeOf(snap) });
    });
    // Arrastrar (ratón o lápiz; en el celular se usa "Mover" dentro de la clase)
    bodyEl.addEventListener("pointerdown", (e) => {
      const blk = e.target.closest(".cb.movable");
      if (!blk || e.button !== 0 || e.pointerType === "touch") return;
      const b = D.range.find((x) => x.id === blk.dataset.bk);
      drag = { b, blk, x0: e.clientX, y0: e.clientY, on: false, offsetMins: 0 };
      const p = at(e.clientX, e.clientY);
      drag.offsetMins = p ? p.mins - minsOf(hm(b.starts_at)) : 0;
      blk.setPointerCapture(e.pointerId);
    });
    const onDrag = (e) => {
      if (!drag.on && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
      drag.on = true;
      drag.blk.classList.add("dragging");
      const p = at(e.clientX, e.clientY);
      if (!p) return;
      const start = Math.max(0, Math.round((p.mins - drag.offsetMins) / 15) * 15);
      drag.target = { day: p.day, start };
      const r = p.col.getBoundingClientRect(), br = bodyEl.getBoundingClientRect();
      ghost.hidden = false;
      ghost.classList.add("moving");
      ghost.style.cssText = `left:${r.left - br.left}px;width:${r.width}px;top:${((start - h0 * 60) / 60) * HOUR_PX}px;height:${(dur(drag.b) / 60) * HOUR_PX}px`;
      ghost.textContent = `${DOW3[isoDow(p.day)]} ${parts(p.day)[2]} · ${timeOf(start)}`;
    };
    bodyEl.addEventListener("pointerup", async () => {
      if (!drag) return;
      const { b, blk, on, target } = drag;
      drag = null;
      ghost.hidden = true; ghost.classList.remove("moving");
      blk.classList.remove("dragging");
      if (!on) return classDialog(b);
      if (!target) return;
      const newStart = zonedLocalToISO(`${target.day}T${timeOf(target.start)}`, S.tz);
      if (newStart === new Date(b.starts_at).toISOString()) return;
      if (new Date(newStart) < new Date()) return toast("No se puede mover una clase al pasado.", "err");
      await moveBooking(b, newStart);
    });
    cal.addEventListener("click", (e) => {
      const blk = e.target.closest(".cb");
      if (blk && !blk.classList.contains("movable")) classDialog(D.range.find((x) => x.id === blk.dataset.bk));
      else if (blk && e.detail === 0) classDialog(D.range.find((x) => x.id === blk.dataset.bk)); // teclado
      const dh = e.target.closest("[data-goday]");
      if (dh) { st.mode = "day"; st.anchor = dh.dataset.goday; refresh({ tracking: false }); }
    });
    // Toque en celular/tableta: abrir la clase
    cal.addEventListener("pointerup", (e) => {
      const blk = e.target.closest(".cb.movable");
      if (blk && e.pointerType === "touch") classDialog(D.range.find((x) => x.id === blk.dataset.bk));
    });
  }

  async function moveBooking(b, newStart) {
    const newEnd = new Date(new Date(newStart).getTime() + dur(b) * 60000).toISOString();
    const ok = await confirmDialog({
      title: "Mover clase",
      text: `${b.full_name}: ${niceDay(dayKey(b.starts_at, S.tz), { weekday: "short", day: "numeric", month: "short" })} ${hm(b.starts_at)} → ${niceDay(dayKey(newStart, S.tz), { weekday: "short", day: "numeric", month: "short" })} ${hm(newStart)}. El aviso de reprogramación queda listo en Mensajes.`,
      confirmLabel: "Mover"
    });
    if (!ok) return;
    try {
      await q((c) => c.from("sms_bookings").update({ starts_at: newStart, ends_at: newEnd }).eq("id", b.id));
      toast("Clase movida.", "ok");
      ctx.refreshCounts();
      refresh();
    } catch (e) { toast(apiErrorText(e), "err", 6000); }
  }

  /* ---- vista Mes ---- */
  function paintMonth(cal, today) {
    const [y, m] = parts(st.anchor);
    const start = mondayOf(`${y}-${pad(m)}-01`);
    const days = [...Array(42)].map((_, i) => addDays(start, i));
    mount(cal, html`
      <div class="cm">
        ${[1, 2, 3, 4, 5, 6, 7].map((n) => html`<div class="cm-h">${DOW3[n]}</div>`)}
        ${days.map((k) => {
          const items = D.range.filter((b) => dayKey(b.starts_at, S.tz) === k);
          const other = parts(k)[1] !== m;
          const done = items.filter((b) => b.status === "completed").length, miss = items.filter((b) => b.status === "no_show").length;
          return html`<div class="cm-d ${other ? "other" : ""} ${k === today ? "today" : ""} ${items.length ? "has" : ""}" data-goday="${k}">
            <div class="cm-top"><b>${parts(k)[2]}</b>
              ${items.length ? html`<span class="cm-n">${items.length}${done ? html` · <i class="ok">${done}✓</i>` : ""}${miss ? html` · <i class="bad">${miss}✗</i>` : ""}</span>` : ""}
              <button type="button" class="cm-add" data-add="${k}" aria-label="Agendar el ${parts(k)[2]}">+</button></div>
            ${items.slice(0, 3).map((b) => { const a = info(b.student_id); return html`<button type="button" class="cm-c s-${b.status}" data-bk="${b.id}" style="--hue:${hueOf(b.student_id)}">
              <b>${hm(b.starts_at)}</b> ${first(b.full_name)}${a ? html` <i>${a.pct}%</i>` : ""}</button>`; })}
            ${items.length > 3 ? html`<span class="cm-more">+${items.length - 3} más</span>` : ""}
          </div>`;
        })}
      </div>`);
    cal.addEventListener("click", (e) => {
      const add = e.target.closest("[data-add]");
      if (add) return newClassDialog({ date: add.dataset.add });
      const c = e.target.closest("[data-bk]");
      if (c) return classDialog(D.range.find((x) => x.id === c.dataset.bk));
      const dd = e.target.closest("[data-goday]");
      if (dd) { st.mode = "day"; st.anchor = dd.dataset.goday; refresh({ tracking: false }); }
    });
  }

  /* ---- vista lista (celular, y Día en celular) ---- */
  function paintAgenda(cal, today) {
    const mon = mondayOf(st.anchor);
    const week = [...Array(7)].map((_, i) => addDays(mon, i));
    const show = st.mode === "day" ? [st.anchor] : week;
    mount(cal, html`
      <div class="cl-strip">${week.map((k) => {
        const n = D.range.filter((b) => dayKey(b.starts_at, S.tz) === k).length;
        return html`<button type="button" class="${k === today ? "today" : ""} ${st.mode === "day" && k === st.anchor ? "sel" : ""} ${n ? "has" : ""}" data-pick="${k}">
          <span>${DOW3[isoDow(k)]}</span><b>${parts(k)[2]}</b><i>${n || "·"}</i></button>`;
      })}</div>
      ${show.map((k) => {
        const items = D.range.filter((b) => dayKey(b.starts_at, S.tz) === k);
        if (st.mode !== "day" && !items.length) return "";
        return html`<section class="cl-day ${k === today ? "today" : ""}">
          <h3>${niceDay(k)} <span class="small muted">${items.length ? items.length + (items.length === 1 ? " clase" : " clases") : ""}</span>
            <span style="flex:1"></span><button class="btn btn-soft btn-sm" type="button" data-add="${k}">+ Clase</button></h3>
          ${items.length ? items.map((b) => card(b)) : html`<div class="empty-state">Sin clases este día. Toca “+ Clase” para agendar.</div>`}
        </section>`;
      })}
      ${st.mode !== "day" && !D.range.length ? html`<div class="empty-state"><b>Sin clases esta semana.</b>Agenda el horario semanal de cada estudiante con “+ Agendar clases”.</div>` : ""}`);
    cal.addEventListener("click", (e) => {
      const pk = e.target.closest("[data-pick]");
      if (pk) { st.mode = "day"; st.anchor = pk.dataset.pick; return paintCal(B()); }
      const add = e.target.closest("[data-add]");
      if (add) return newClassDialog({ date: add.dataset.add });
      const qa = e.target.closest("[data-quick]");
      if (qa) return quickStatus(D.range.find((x) => x.id === qa.dataset.id), qa.dataset.quick);
      const c = e.target.closest("[data-bk]");
      if (c) return classDialog(D.range.find((x) => x.id === c.dataset.bk));
    });
  }

  function card(b) {
    const { a, n, stepNo } = chipInfo(b);
    const past = new Date(b.starts_at) <= new Date();
    return html`<div class="cl-card s-${b.status}" style="--hue:${hueOf(b.student_id)}">
      <button type="button" class="cl-card-main" data-bk="${b.id}">
        <span class="cl-time">${hm(b.starts_at)}<span>${dur(b)} min</span></span>
        <span class="cl-who"><b>${b.full_name}</b> ${badge("booking", b.status)}
          <span class="small muted" style="display:block">${stepNo ? `Paso ${stepNo} · ${stepTitle(stepNo)}` : b.session_type_name || ""}${b.schedule_id ? " · semanal" : ""}</span>
          ${n && n.covered ? html`<span class="cl-note">Vimos: ${n.covered}</span>` : n && n.plan ? html`<span class="cl-plan">Plan: ${n.plan}</span>` : ""}
          ${a && a.gaps.length ? html`<span class="small" style="color:var(--pink)">${a.gaps.length} pendiente${a.gaps.length === 1 ? "" : "s"} de lo ya visto</span>` : ""}</span>
        ${a ? ring(a.pct) : ""}
      </button>
      ${b.status === "confirmed" && past ? html`<div class="cl-quick">
        <button class="btn btn-primary btn-sm" type="button" data-quick="completed" data-id="${b.id}">✓ Asistió</button>
        <button class="btn btn-soft btn-sm" type="button" data-quick="no_show" data-id="${b.id}">✗ No asistió</button></div>` : ""}
    </div>`;
  }
  const ring = (p, big) => html`<span class="ring ${big ? "big" : ""}" style="--p:${p}" aria-label="${p}% de su ruta"><span>${p}%</span></span>`;

  async function quickStatus(b, status) {
    try {
      await q((c) => c.from("sms_bookings").update({ status }).eq("id", b.id));
      toast(status === "completed" ? `${first(b.full_name)}: asistió ✓` : `${first(b.full_name)}: no asistió`, "ok");
      ctx.refreshCounts();
      await refresh();
    } catch (e) { toast(apiErrorText(e), "err"); }
  }

  /* ================= diálogo de una clase ================= */
  function classDialog(b) {
    if (!b) return;
    const sid = b.student_id;
    const a = info(sid);
    const n = D.notes[b.id] || {};
    const future = new Date(b.starts_at) > new Date();
    const R = a ? a.route : steps();
    const stepDefault = n.step_no || (a && a.cur ? a.cur.step_no : (R[0] || {}).step_no);
    const prevNote = a ? D.recent.filter((x) => x.student_id === sid && x.id !== b.id && new Date(x.starts_at) < new Date(b.starts_at) && D.notes[x.id]).map((x) => ({ b: x, n: D.notes[x.id] })).pop() : null;
    let dirty = false;
    openDialog({
      title: `${b.full_name} · ${hm(b.starts_at)}`,
      wide: true,
      submitLabel: "Guardar clase",
      body: html`
        <div class="cd-head">
          ${a ? ring(a.pct, true) : ""}
          <div style="flex:1;min-width:0">
            <p style="margin:0">${niceDay(dayKey(b.starts_at, S.tz))} · ${hm(b.starts_at)}–${hm(b.ends_at)} ${badge("booking", b.status)}${b.schedule_id ? html` <span class="badge">Semanal</span>` : ""}</p>
            ${a ? html`<p class="small" style="margin:4px 0 0">Va en <b>${a.cur ? `Paso ${a.cur.step_no} · ${a.cur.title}` : "Ruta completa"}</b> · ${a.stepsDone}/${a.stepsTotal} pasos de su ruta · entró ${a.entry}</p>
              <p class="small muted" style="margin:2px 0 0">${a.gaps.length ? html`<span style="color:var(--pink)">${a.gaps.length} pendientes de lo ya visto</span> · ` : ""}Última clase: ${a.lastClass ? relative(a.lastClass.starts_at) : "sin registro"}</p>` : ""}
            ${b.meeting_url ? html`<p class="small" style="margin:4px 0 0"><a href="${b.meeting_url}" target="_blank" rel="noopener">Abrir enlace de la clase ↗</a></p>` : ""}
          </div>
        </div>
        ${prevNote ? html`<div class="cd-prev"><b>Clase anterior (${d(prevNote.b.starts_at)}):</b> ${prevNote.n.covered || prevNote.n.plan || "—"}${prevNote.n.homework ? html` · <b>Tarea:</b> ${prevNote.n.homework}` : ""}${prevNote.n.note ? html` · <b>Nota:</b> ${prevNote.n.note}` : ""}</div>` : ""}
        <div class="btn-row cd-acts">
          ${b.status === "confirmed" && !future ? html`<button class="btn btn-primary btn-sm" type="button" data-st="completed">✓ Asistió</button><button class="btn btn-soft btn-sm" type="button" data-st="no_show">✗ No asistió</button>` : ""}
          ${["completed", "no_show"].includes(b.status) ? html`<button class="btn btn-soft btn-sm" type="button" data-st="confirmed">Deshacer (${label("booking", b.status).toLowerCase()})</button>` : ""}
          ${b.status === "requested" ? html`<button class="btn btn-primary btn-sm" type="button" data-bka="confirm">Confirmar</button>` : ""}
          ${ACTIVE.includes(b.status) ? html`<button class="btn btn-soft btn-sm" type="button" data-bka="edit">Mover / editar</button><button class="btn btn-soft btn-sm" type="button" data-bka="cancel">Cancelar esta clase</button>` : ""}
          ${b.schedule_id ? html`<button class="btn btn-soft btn-sm" type="button" data-stop="${b.schedule_id}">Detener horario semanal</button>` : ""}
          ${a ? html`<button class="btn btn-soft btn-sm" type="button" data-seg="${sid}">Seguimiento</button>` : ""}
          <a class="btn btn-soft btn-sm" href="#/persona/${sid}">Ficha</a>
        </div>
        ${future ? html`<div class="field"><label for="cd-plan">Plan para esta clase (boceto)</label>
          <textarea class="input" id="cd-plan" name="plan" maxlength="1000" placeholder="${a && a.gaps[0] ? "Ej.: repasar " + (a.gaps[0].kind === "item" ? a.gaps[0].item.text : a.gaps[0].step.title) + " y avanzar" : "Qué quieres trabajar"}">${n.plan || ""}</textarea></div>` : html`<input type="hidden" name="plan" value="${n.plan || ""}">`}
        <div class="field"><label for="cd-step">Paso trabajado</label>
          <select class="input" id="cd-step" name="step_no">${selectOptions(steps().map((s) => ({ value: s.step_no, label: `${s.step_no} · ${s.title}${R.some((r) => r.step_no === s.step_no) ? "" : " (fuera de su ruta)"}` })), stepDefault, { empty: "— Repaso / ninguno —" })}</select></div>
        <div id="cd-check"></div>
        <div class="field"><label for="cd-cov">Qué vimos</label><textarea class="input" id="cd-cov" name="covered" maxlength="2000" placeholder="Temas, ejercicios, en qué parte quedamos…">${n.covered || ""}</textarea></div>
        <div class="grid2">
          <div class="field"><label for="cd-hw">Tarea</label><textarea class="input" id="cd-hw" name="homework" maxlength="1000">${n.homework || ""}</textarea></div>
          <div class="field"><label for="cd-note">Nota para la próxima vez</label><textarea class="input" id="cd-note" name="note" maxlength="1000" placeholder="Qué repasar al volver, dificultades…">${n.note || ""}</textarea></div>
        </div>`,
      onOpen: (form, dlg) => {
        const paintCheck = () => {
          const box = $("#cd-check", form);
          const no = Number(form.elements.step_no.value);
          if (!no || !a) { mount(box, ""); return; }
          const prog = (D.prog[sid] || {})[no] || {};
          const doneMap = D.itemDone[sid] || new Map();
          const its = D.itemsBy[no] || [];
          mount(box, html`<div class="cd-check"><p class="small muted" style="margin:0 0 4px">Marca lo que quedó dominado:</p>
            ${its.map((it) => html`<label class="check-line"><input type="checkbox" data-item="${it.id}" ${raw(doneMap.has(it.id) ? "checked" : "")}><span>${it.text}</span></label>`)}
            <label class="check-line strong"><input type="checkbox" data-stepdone="${no}" ${raw(prog.status === "completed" ? "checked" : "")}><span>Paso ${no} completo: ${stepTitle(no)}</span></label>
            ${!its.length ? html`<p class="small muted" style="margin:4px 0 0">Este paso no tiene puntos. Agrégalos en Clases → Ruta y puntos.</p>` : ""}</div>`);
        };
        form.elements.step_no.addEventListener("change", paintCheck);
        paintCheck();
        form.addEventListener("click", async (e) => {
          const sb = e.target.closest("[data-st]");
          if (sb) {
            try {
              await q((c) => c.from("sms_bookings").update({ status: sb.dataset.st }).eq("id", b.id));
              b.status = sb.dataset.st; dirty = true;
              toast(sb.dataset.st === "completed" ? "Asistió ✓ — guarda las notas abajo." : sb.dataset.st === "no_show" ? "Marcada: no asistió." : "Estado restablecido.", "ok");
              ctx.refreshCounts();
              $$("[data-st]", form).forEach((x) => { x.disabled = true; });
            } catch (err) { toast(apiErrorText(err), "err"); }
          }
          const ba = e.target.closest("[data-bka]");
          if (ba) { dlg.close(); dlg.remove(); bookingAction(ba.dataset.bka, b, () => { ctx.refreshCounts(); refresh(); }); }
          const sp = e.target.closest("[data-stop]");
          if (sp) { dlg.close(); dlg.remove(); stopSchedule(D.schedules.find((x) => x.id === sp.dataset.stop) || { id: sp.dataset.stop, student_id: sid }, dayKey(b.starts_at, S.tz)); }
          const sg = e.target.closest("[data-seg]");
          if (sg) { dlg.close(); dlg.remove(); studentPanel(sg.dataset.seg); }
          if (e.target.closest("a[href^='#/persona']")) { dlg.close(); dlg.remove(); }
        });
        dlg.addEventListener("close", () => { if (dirty) refresh(); });
      },
      onSubmit: async (form) => {
        const v = (k) => (form.elements[k] ? form.elements[k].value.trim() : "");
        const row = { booking_id: b.id, student_id: sid, step_no: v("step_no") ? Number(v("step_no")) : null,
          plan: v("plan") || null, covered: v("covered") || null, homework: v("homework") || null, note: v("note") || null };
        await q((c) => c.from("sms_class_notes").upsert(row, { onConflict: "booking_id" }));
        await applyChecks(form, sid);
        toast("Clase guardada.", "ok");
        await refresh();
      }
    });
  }

  /** Aplica las casillas data-item / data-stepdone de un formulario. */
  async function applyChecks(root, sid) {
    const doneMap = D.itemDone[sid] || new Map();
    const add = [], del = [];
    $$("[data-item]", root).forEach((cb) => {
      const has = doneMap.has(cb.dataset.item);
      if (cb.checked && !has) add.push({ student_id: sid, item_id: cb.dataset.item });
      if (!cb.checked && has) del.push(cb.dataset.item);
    });
    if (add.length) await q((c) => c.from("sms_item_progress").upsert(add, { onConflict: "student_id,item_id", ignoreDuplicates: true }));
    if (del.length) await q((c) => c.from("sms_item_progress").delete().eq("student_id", sid).in("item_id", del));
    for (const cb of $$("[data-stepdone]", root)) {
      const no = Number(cb.dataset.stepdone);
      const p = (D.prog[sid] || {})[no] || {};
      const was = p.status === "completed";
      if (cb.checked !== was) await setStep(sid, no, cb.checked);
    }
  }
  async function setStep(sid, no, done) {
    const p = (D.prog[sid] || {})[no] || {};
    const status = done ? "completed" : (p.started_at ? "in_progress" : "not_started");
    await q((c) => c.from("sms_progress").upsert({ student_id: sid, step_no: no, status }, { onConflict: "student_id,step_no" }));
    (D.prog[sid] = D.prog[sid] || {})[no] = { ...p, status };
  }

  /* ================= agendar clases ================= */
  function newClassDialog({ student = null, date = null, time = null } = {}) {
    let picked = student ? { id: student.id, full_name: student.full_name } : null;
    const startDate = date && date >= todayKey() ? date : todayKey();
    const dows = new Set(date ? [isoDow(date)] : []);
    const pre = picked ? D.byId[picked.id] : null;
    const planEnd = pre && (pre.plan_ends_at || pre.plan_renews_at);
    openDialog({
      title: "Agendar clases",
      submitLabel: "Agendar",
      wide: true,
      body: html`
        <div id="nc-picker">${picked ? html`<p style="margin:0 0 8px"><b>${picked.full_name}</b></p>` : ""}</div>
        <div id="nc-existing"></div>
        <div class="seg2" role="radiogroup" aria-label="Repetición">
          <label><input type="radio" name="rep" value="weekly" checked><span>↻ Cada semana</span></label>
          <label><input type="radio" name="rep" value="once"><span>Una sola vez</span></label>
        </div>
        <div class="field" data-weekly><span class="lbl">Días de clase</span>
          <div class="daypick">${[1, 2, 3, 4, 5, 6, 7].map((n) => html`<label title="${DOW[n]}"><input type="checkbox" name="dow" value="${n}" ${raw(dows.has(n) ? "checked" : "")}><span>${DOW1[n]}</span></label>`)}</div></div>
        <div class="field" data-once hidden><label for="nc-date">Fecha</label><input class="input" id="nc-date" name="date" type="date" min="${todayKey()}" value="${startDate}"></div>
        <div class="field"><label for="nc-time">Hora (${S.tz.replace(/_/g, " ")})</label>
          <div class="timepick">
            <button class="btn btn-soft btn-sm" type="button" data-tadj="-15" aria-label="15 minutos antes">−15</button>
            <input class="input" id="nc-time" name="time" type="time" step="300" value="${time || "19:00"}" required>
            <button class="btn btn-soft btn-sm" type="button" data-tadj="15" aria-label="15 minutos después">+15</button>
          </div>
          <div class="chips" style="margin-top:8px">${QUICK_TIMES.map((t) => html`<button type="button" class="filter-chip" data-time="${t}">${t}</button>`)}</div></div>
        <div class="field"><span class="lbl">Duración</span>
          <div class="chips">${DURATIONS.map((m) => html`<label class="chip"><input type="radio" name="mins" value="${m}" ${raw(m === 60 ? "checked" : "")}><span>${m} min</span></label>`)}</div></div>
        <div class="grid2" data-weekly>
          <div class="field"><label for="nc-from">Desde</label><input class="input" id="nc-from" name="from" type="date" min="${todayKey()}" value="${startDate}"></div>
          <div class="field"><label for="nc-until">Hasta</label>
            <select class="input" id="nc-until" name="until">
              <option value="">Sin fecha de fin (se renueva sola)</option>
              <option value="4">4 semanas</option><option value="8">8 semanas</option><option value="12">12 semanas</option>
              ${planEnd ? html`<option value="plan">Fin del plan (${d(planEnd + "T12:00:00")})</option>` : ""}
              <option value="date">Elegir fecha…</option>
            </select>
            <input class="input" name="until_date" type="date" style="margin-top:6px" hidden></div>
        </div>
        <details class="field"><summary class="small">Canal y enlace de la clase</summary>
          <div class="grid2" style="margin-top:8px">
            <div class="field"><label for="nc-ch">Canal</label><select class="input" id="nc-ch" name="channel">${selectOptions(CHANNELS.map((c) => ({ value: c, label: label("channel", c) })), "meet", { empty: "Sin definir" })}</select></div>
            <div class="field"><label for="nc-url">Enlace fijo</label><input class="input" id="nc-url" name="meeting_url" type="url" placeholder="https://meet.google.com/…"></div>
          </div></details>
        <p class="nc-sum" id="nc-sum"></p>`,
      onOpen: (form) => {
        const showExisting = () => {
          const box = $("#nc-existing", form);
          if (!picked) return mount(box, "");
          const a = info(picked.id);
          const sc = D.schedules.filter((x) => x.student_id === picked.id);
          mount(box, sc.length || a ? html`<p class="small muted" style="margin:0 0 10px">
            ${a ? html`${a.pct}% de su ruta · va en ${a.cur ? "Paso " + a.cur.step_no : "ruta completa"}. ` : ""}
            ${sc.length ? html`Ya tiene: ${sc.map((x) => `${DOW3[x.weekday]} ${x.start_time.slice(0, 5)}`).join(", ")}.` : "Aún sin horario semanal."}</p>` : "");
        };
        if (!picked) studentPicker($("#nc-picker", form), (p) => { picked = { id: p.id, full_name: p.name }; showExisting(); sum(); });
        showExisting();
        const sum = () => {
          const f = form.elements;
          const once = f.rep.value === "once";
          const days = $$('input[name="dow"]:checked', form).map((x) => Number(x.value));
          const t = f.time.value || "—", m = Number(form.querySelector('input[name="mins"]:checked').value);
          const end = f.time.value ? timeOf(minsOf(f.time.value) + m) : "";
          $$("[data-weekly]", form).forEach((x) => { x.hidden = once; });
          $$("[data-once]", form).forEach((x) => { x.hidden = !once; });
          f.until_date.hidden = f.until.value !== "date";
          let txt;
          if (once) txt = `Una clase el ${f.date.value ? niceDay(f.date.value) : "—"}, ${t}–${end}.`;
          else if (!days.length) txt = "Elige uno o más días.";
          else {
            const u = f.until.value;
            const until = u === "" ? "sin fecha de fin: siempre quedan 8 semanas agendadas" : u === "plan" ? "hasta el fin del plan" : u === "date" ? (f.until_date.value ? "hasta el " + niceDay(f.until_date.value) : "elige la fecha final") : `durante ${u} semanas`;
            txt = `${days.map((n) => DOW[n]).join(", ")} · ${t}–${end} · desde el ${niceDay(f.from.value || todayKey(), { day: "numeric", month: "long" })} · ${until}.`;
          }
          mount($("#nc-sum", form), html`<b>${picked ? picked.full_name + ": " : ""}</b>${txt}`);
        };
        form.addEventListener("input", sum);
        form.addEventListener("change", sum);
        form.addEventListener("click", (e) => {
          const tb = e.target.closest("[data-time]");
          if (tb) { form.elements.time.value = tb.dataset.time; sum(); }
          const ta = e.target.closest("[data-tadj]");
          if (ta) { const v = form.elements.time.value || "19:00"; form.elements.time.value = timeOf((minsOf(v) + Number(ta.dataset.tadj) + 1440) % 1440); sum(); }
        });
        sum();
      },
      onSubmit: async (form) => {
        if (!picked) throw userError("Elige el estudiante.");
        const f = form.elements;
        const time = f.time.value;
        if (!/^\d{2}:\d{2}$/.test(time)) throw userError("Indica la hora.");
        const mins = Number(form.querySelector('input[name="mins"]:checked').value);
        const url = f.meeting_url.value.trim();
        if (url && !/^https:\/\//.test(url)) throw userError("El enlace debe empezar por https://");
        const channel = f.channel.value || null;
        if (f.rep.value === "once") {
          if (!f.date.value) throw userError("Elige la fecha.");
          const startsAt = zonedLocalToISO(`${f.date.value}T${time}`, S.tz);
          if (new Date(startsAt) < new Date()) throw userError("Esa hora ya pasó.");
          const endsAt = new Date(new Date(startsAt).getTime() + mins * 60000).toISOString();
          await q((c) => c.from("sms_bookings").insert({ student_id: picked.id, starts_at: startsAt, ends_at: endsAt, status: "confirmed",
            session_type: S.sessionTypes.some((t) => t.code === "class") ? "class" : "other", channel, meeting_url: url || null, origin: "admin" }));
          toast("Clase agendada. El aviso de confirmación quedó en Mensajes.", "ok", 5000);
          ctx.refreshCounts();
          st.anchor = f.date.value;
          refresh();
          return;
        }
        const days = $$('input[name="dow"]:checked', form).map((x) => Number(x.value));
        if (!days.length) throw userError("Elige al menos un día.");
        const from = f.from.value || todayKey();
        let until = null;
        if (f.until.value === "plan") until = planEnd;
        else if (f.until.value === "date") { if (!f.until_date.value) throw userError("Elige la fecha final."); until = f.until_date.value; }
        else if (f.until.value) until = addDays(from, Number(f.until.value) * 7 - 1);
        if (until && until < from) throw userError("La fecha final es anterior al inicio.");
        const dup = D.schedules.find((x) => x.student_id === picked.id && days.includes(x.weekday) && x.start_time.slice(0, 5) === time);
        if (dup) throw userError(`Ya tiene clase los ${DOW[dup.weekday].toLowerCase()} a las ${time}.`);
        const rows = days.map((n) => ({ student_id: picked.id, weekday: n, start_time: time, minutes: mins, channel, meeting_url: url || null, valid_from: from, valid_until: until }));
        const created = await q((c) => c.from("sms_class_schedules").insert(rows).select("id"));
        let n = 0; const skipped = [];
        for (const r of created) {
          const res = await rpc("sms_class_generate", { p_schedule: r.id, p_until: until || null });
          n += res.created || 0;
          skipped.push(...(res.skipped || []));
        }
        ctx.refreshCounts();
        st.anchor = from;
        await refresh();
        if (skipped.length) {
          openDialog({
            title: `${n} clases agendadas · ${skipped.length} sin agendar`,
            body: html`<p>Estas fechas no se agendaron. Puedes moverlas a mano desde el calendario:</p>
              <ul>${skipped.map((s) => html`<li><b>${niceDay(s.date, { weekday: "short", day: "numeric", month: "short" })} ${hm(s.starts_at)}</b> — ${s.reason === "blocked" ? "día bloqueado en la Agenda" : "se cruza con " + (s.with || "otra sesión")}</li>`)}</ul>`
          });
        } else toast(`${n} clases agendadas para ${picked.full_name}.`, "ok", 5000);
      }
    });
  }

  async function stopSchedule(sc, fromKey) {
    const ok = await confirmDialog({
      title: "Detener horario semanal",
      text: `${D.byId[sc.student_id] ? D.byId[sc.student_id].full_name : ""}${sc.weekday ? ` · ${DOW[sc.weekday]} ${sc.start_time.slice(0, 5)}` : ""}. Se cancelan sus clases desde el ${niceDay(fromKey || todayKey(), { day: "numeric", month: "long" })} (sin avisos uno por uno; avísale tú por WhatsApp). Las clases pasadas y sus notas se conservan.`,
      confirmLabel: "Detener", danger: true
    });
    if (!ok) return;
    try {
      const r = await rpc("sms_class_stop", { p_schedule: sc.id, p_from: fromKey || todayKey() });
      toast(`Horario detenido: ${r.cancelled} clase(s) futuras canceladas.`, "ok", 5000);
      ctx.refreshCounts();
      refresh();
    } catch (e) { toast(apiErrorText(e), "err"); }
  }

  /* ================= SEGUIMIENTO ================= */
  function paintSeg(body) {
    body = freshen(body);
    const rows = D.students.filter((s) => s.status === "active").map((s) => ({ s, a: info(s.id) }));
    let list = rows;
    const t = safeTerm(st.q).toLowerCase();
    if (t) list = list.filter((r) => r.s.full_name.toLowerCase().includes(t));
    if (st.segFilter === "away") list = list.filter((r) => r.a.days === null || r.a.days > 7);
    if (st.segFilter === "gaps") list = list.filter((r) => r.a.gaps.length);
    if (st.segFilter === "nosched") list = list.filter((r) => !r.a.schedules.length);
    list.sort((x, y) => st.segSort === "name" ? x.s.full_name.localeCompare(y.s.full_name)
      : st.segSort === "pct" ? x.a.pct - y.a.pct
      : (y.a.days ?? 9999) - (x.a.days ?? 9999));
    const away = rows.filter((r) => r.a.days === null || r.a.days > 7).length;
    const gaps = rows.filter((r) => r.a.gaps.length).length;
    const nos = rows.filter((r) => !r.a.schedules.length).length;
    const avg = rows.length ? Math.round(rows.reduce((n, r) => n + r.a.pct, 0) / rows.length) : 0;
    const COLS = "2fr 1.2fr 1.6fr 1fr 1.1fr";
    mount(body, html`
      <div class="kpis">
        <div class="kpi"><b>${rows.length}</b><span>Estudiantes activos</span></div>
        <div class="kpi"><b>${avg}%</b><span>Avance promedio de su ruta</span></div>
        <button type="button" class="kpi ${away ? "alert" : ""}" data-sf="away"><b>${away}</b><span>Sin clase hace 8+ días</span></button>
        <button type="button" class="kpi ${gaps ? "alert" : ""}" data-sf="gaps"><b>${gaps}</b><span>Con pendientes atrás</span></button>
        <button type="button" class="kpi" data-sf="nosched"><b>${nos}</b><span>Sin horario semanal</span></button>
      </div>
      <form class="toolbar" role="search" id="seg-f">
        <input class="input search" name="q" type="search" placeholder="Buscar estudiante" value="${st.q}" aria-label="Buscar estudiante">
        <select class="input" name="sort" aria-label="Ordenar">${selectOptions([{ value: "away", label: "Más tiempo sin clase" }, { value: "pct", label: "Menos avance" }, { value: "name", label: "Nombre" }], st.segSort)}</select>
      </form>
      <div class="filters">${[["all", "Todos"], ["away", "Sin clase 8+ días"], ["gaps", "Con pendientes"], ["nosched", "Sin horario"]].map(([k, l]) =>
        html`<button class="filter-chip" type="button" data-sf="${k}" aria-pressed="${st.segFilter === k}">${l}</button>`)}</div>
      ${list.length ? html`<div class="rows">
        <div class="row head" style="--cols:${COLS}"><span>Estudiante</span><span>Avance de su ruta</span><span>Va en</span><span>Última clase</span><span>Próxima</span></div>
        ${list.map(({ s, a }) => html`<div class="row clickable" data-open-seg="${s.id}" style="--cols:${COLS}">
          <span class="name">${s.full_name}<span class="sub">Entró ${a.entry}${a.schedules.length ? " · " + a.schedules.map((x) => `${DOW3[x.weekday]} ${x.start_time.slice(0, 5)}`).join(", ") : " · sin horario"}</span></span>
          <span class="seg-pct">${ring(a.pct)}<span><b>${a.stepsDone}/${a.stepsTotal}</b> pasos<span class="progress-bar" style="display:block;margin-top:4px;width:110px"><i style="width:${a.pct}%"></i></span></span></span>
          <span><span class="cell-label">Va en:</span>${a.cur ? `Paso ${a.cur.step_no} · ${a.cur.title}` : "Ruta completa"}
            ${a.gaps.length ? html`<span class="sub" style="color:var(--pink)">${a.gaps.length} pendiente${a.gaps.length === 1 ? "" : "s"} atrás</span>` : html`<span class="sub">Sin huecos</span>`}</span>
          <span><span class="cell-label">Última:</span><span class="${a.days === null || a.days > 14 ? "overdue" : ""}">${a.lastClass ? relative(a.lastClass.starts_at) : "Sin clases"}</span>${a.missesInRow ? html`<span class="sub" style="color:var(--pink)">${a.missesInRow} falta(s) seguidas</span>` : ""}</span>
          <span><span class="cell-label">Próxima:</span>${a.next ? html`${DOW3[isoDow(dayKey(a.next.starts_at, S.tz))]} ${d(a.next.starts_at)} ${hm(a.next.starts_at)}` : html`<span class="muted">—</span>`}</span>
        </div>`)}</div>`
      : html`<div class="empty-state"><b>No hay estudiantes con este filtro.</b>Los estudiantes activos aparecen aquí con el avance de su ruta.</div>`}`);
    const form = $("#seg-f", body);
    let timer;
    form.addEventListener("input", (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        st.q = form.elements.q.value; st.segSort = form.elements.sort.value;
        const pos = form.elements.q.selectionStart;
        paintSeg(B());
        const qi = $("#seg-f", B()).elements.q; qi.focus(); try { qi.setSelectionRange(pos, pos); } catch (er) { /* */ }
      }, e.target.name === "q" ? 250 : 0);
    });
    form.addEventListener("submit", (e) => e.preventDefault());
    body.addEventListener("click", (e) => {
      const sf = e.target.closest("[data-sf]");
      if (sf) { st.segFilter = st.segFilter === sf.dataset.sf && sf.classList.contains("kpi") ? "all" : sf.dataset.sf; return paintSeg(B()); }
      const r = e.target.closest("[data-open-seg]");
      if (r) studentPanel(r.dataset.openSeg);
    });
  }

  /* ---- panel de un estudiante: dónde va, checklist, horario, clases ---- */
  function studentPanel(sid, tab = "donde") {
    let stu = D.byId[sid];
    if (!stu) { location.hash = "#/persona/" + sid; return; }
    let cur = tab;
    const openSteps = new Set();
    const { dlg, form } = openDialog({ title: stu.full_name, wide: true, body: html`<div id="sp"></div>` });
    dlg.classList.add("dlg-xl");
    const box = $("#sp", form);
    const repaint = () => {
      stu = D.byId[sid] || stu;
      const a = info(sid);
      mount(box, html`
        <div class="cd-head">${ring(a.pct, true)}<div style="flex:1;min-width:0">
          <p style="margin:0"><b>${a.cur ? `Va en el paso ${a.cur.step_no} · ${a.cur.title}` : "Completó su ruta"}</b></p>
          <p class="small muted" style="margin:2px 0 0">${a.stepsDone}/${a.stepsTotal} pasos · ${a.done}/${a.total} puntos · entró ${a.entry}${a.exempt ? ` (${a.exempt} pasos exentos)` : ""}</p></div>
          <a class="btn btn-soft btn-sm" href="#/persona/${sid}" data-close-go>Ficha</a></div>
        <div class="tabs" role="tablist" style="margin-top:12px">
          ${[["donde", "Dónde va"], ["check", "Checklist"], ["horario", `Horario (${a.schedules.length})`], ["clases", "Clases"]].map(([k, t]) =>
            html`<button type="button" role="tab" data-sptab="${k}" aria-selected="${cur === k}">${t}</button>`)}
        </div>
        <div id="sp-body" style="margin-top:12px"></div>`);
      const b = $("#sp-body", box);
      ({ donde: spDonde, check: spCheck, horario: spHorario, clases: spClases })[cur](b, a);
    };
    const reloadAndPaint = async () => { await refresh(); if (document.body.contains(box)) repaint(); };

    function spDonde(b, a) {
      const lastN = a.lastClass ? D.notes[a.lastClass.id] : null;
      const nextN = a.next ? D.notes[a.next.id] : null;
      mount(b, html`
        ${a.cur ? html`<div class="sp-now"><p class="kicker">Retomar aquí</p><h3>Paso ${a.cur.step_no} · ${a.cur.title}</h3>
          ${a.cur.completion_criteria ? html`<p class="small" style="margin:4px 0"><b>Para completarlo:</b> ${a.cur.completion_criteria}</p>` : ""}
          ${a.cur.url ? html`<a class="small" href="${a.cur.url}" target="_blank" rel="noopener">Abrir la lección ↗</a>` : ""}
          ${a.pendingNow.length ? html`<div style="margin-top:8px">${a.pendingNow.map((it) => html`<label class="check-line"><input type="checkbox" data-quickitem="${it.id}"><span>${it.text}</span></label>`)}</div>` : ""}
          <button class="btn btn-soft btn-sm" type="button" style="margin-top:8px" data-quickstep="${a.cur.step_no}">✓ Marcar paso ${a.cur.step_no} como completo</button></div>` : ""}
        <div class="cols" style="margin-top:12px">
          <section class="panel"><h2>Última clase <span class="spacer"></span><span class="small muted">${a.lastClass ? d(a.lastClass.starts_at) + " · " + relative(a.lastClass.starts_at) : ""}</span></h2>
            ${lastN ? html`${lastN.step_no ? html`<p class="small muted" style="margin:0">Paso ${lastN.step_no} · ${stepTitle(lastN.step_no)}</p>` : ""}
              ${lastN.covered ? html`<p style="margin:6px 0"><b>Vimos:</b> ${lastN.covered}</p>` : ""}
              ${lastN.homework ? html`<p style="margin:6px 0"><b>Tarea:</b> ${lastN.homework}</p>` : ""}
              ${lastN.note ? html`<p style="margin:6px 0"><b>Nota:</b> ${lastN.note}</p>` : ""}`
              : html`<p class="small muted">${a.lastClass ? "Esa clase no tiene notas." : "Aún no hay clases realizadas."}</p>`}
            ${a.missesInRow ? html`<p class="small" style="color:var(--pink);margin:6px 0 0">${a.missesInRow} falta(s) seguidas desde entonces.</p>` : ""}
            ${a.next ? html`<p class="small" style="margin:10px 0 0">Próxima: <b>${DOW[isoDow(dayKey(a.next.starts_at, S.tz))]} ${d(a.next.starts_at)}, ${hm(a.next.starts_at)}</b>${nextN && nextN.plan ? " · plan: " + nextN.plan : ""}</p>` : html`<p class="small muted" style="margin:10px 0 0">Sin próxima clase agendada.</p>`}
          </section>
          <section class="panel"><h2>Le falta de lo ya visto <span class="spacer"></span>${badge("x", a.gaps.length ? "pending" : "done", String(a.gaps.length))}</h2>
            ${a.gaps.length ? a.gaps.map((g) => html`<label class="check-line">${g.kind === "item"
                ? html`<input type="checkbox" data-quickitem="${g.item.id}"><span>${g.item.text}<span class="sub">Paso ${g.step.step_no} · ${g.step.title}</span></span>`
                : html`<input type="checkbox" data-quickstep="${g.step.step_no}"><span>Paso ${g.step.step_no} · ${g.step.title}<span class="sub">Saltó este paso: no está cerrado</span></span>`}</label>`)
              : html`<p class="small muted">Nada atrás sin cerrar.${D.items.length ? "" : " Agrega puntos a cada paso en “Ruta y puntos” para un control más fino."}</p>`}
          </section>
        </div>
        <div class="btn-row" style="margin-top:12px">
          <button class="btn btn-primary btn-sm" type="button" data-sp-new>+ Agendar clases</button>
          <button class="btn btn-soft btn-sm" type="button" data-copy>Copiar resumen</button>
          ${stu.whatsapp ? html`<a class="btn btn-soft btn-sm" target="_blank" rel="noopener" href="${waLink(stu.whatsapp, `Hola ${first(stu.full_name)}, ¿cómo vas? Te escribo para retomar tus clases. Quedamos en ${a.cur ? "el paso " + a.cur.step_no + " (" + a.cur.title + ")" : "la etapa final"}.`)}">WhatsApp para retomar</a>` : ""}
        </div>`);
    }

    function spCheck(b, a) {
      const all = steps();
      const doneMap = D.itemDone[sid] || new Map();
      const prog = D.prog[sid] || {};
      const presets = entryPresets(S.settings);
      const ov = stu.route_overrides || {};
      const entry = stu.route_entry_step || (all[0] || {}).step_no;
      mount(b, html`
        <div class="grid2">
          <div class="field"><label for="sp-preset">Nivel de entrada</label>
            <select class="input" id="sp-preset">${selectOptions(presets.map((p) => ({ value: p.step, label: `${p.label} → paso ${p.step}` })), presets.some((p) => Number(p.step) === Number(entry)) ? entry : "", { empty: "Personalizado…" })}</select></div>
          <div class="field"><label for="sp-entry">Su ruta empieza en</label>
            <select class="input" id="sp-entry">${selectOptions(all.map((s) => ({ value: s.step_no, label: `${s.step_no} · ${s.title}` })), entry)}</select></div>
        </div>
        <p class="small muted" style="margin:-4px 0 10px">Los pasos anteriores quedan exentos: no cuentan como pendientes ni en su %. Abre uno para incluirlo como repaso.</p>
        <div class="steps">${all.map((s) => {
          const inR = a.route.some((r) => r.step_no === s.step_no);
          const p = prog[s.step_no] || {};
          const its = D.itemsBy[s.step_no] || [];
          const nd = its.filter((it) => doneMap.has(it.id)).length;
          const isCur = a.cur && a.cur.step_no === s.step_no;
          const open = openSteps.has(s.step_no) || (isCur && !openSteps.has(-s.step_no));
          return html`<div class="ck ${inR ? "" : "out"} ${p.status === "completed" ? "done" : ""} ${isCur ? "now" : ""} ${open ? "open" : ""}">
            <div class="ck-head">
              <input type="checkbox" class="ck-box" data-stepbox="${s.step_no}" ${raw(p.status === "completed" ? "checked" : "")} ${raw(inR ? "" : "disabled")} aria-label="Paso ${s.step_no} completo">
              <button type="button" class="ck-toggle" data-cktoggle="${s.step_no}" aria-expanded="${open}">
                <span class="no">${s.step_no}</span>
                <span class="ck-t">${s.title}<span class="sub">${!inR ? "Exento por nivel" : p.status === "completed" ? "Completado " + (p.completed_at ? d(p.completed_at) : "") : isCur ? "Va aquí" : "Pendiente"}${its.length ? ` · ${nd}/${its.length} puntos` : ""}</span></span>
                <span class="ck-chev" aria-hidden="true">›</span>
              </button>
            </div>
            <div class="ck-body">
              ${its.map((it) => html`<label class="check-line"><input type="checkbox" data-itembox="${it.id}" ${raw(doneMap.has(it.id) ? "checked" : "")} ${raw(inR ? "" : "disabled")}><span>${it.text}${doneMap.has(it.id) ? html`<span class="sub">${d(doneMap.get(it.id))}</span>` : ""}</span></label>`)}
              ${!its.length ? html`<p class="small muted" style="margin:4px 0">Sin puntos en este paso.</p>` : ""}
              <div class="btn-row" style="margin-top:6px">
                ${inR ? html`<button class="btn btn-soft btn-sm" type="button" data-upto="${s.step_no}">Marcar todo hasta aquí</button>
                  ${s.step_no >= entry ? html`<button class="btn btn-soft btn-sm" type="button" data-ov="out" data-no="${s.step_no}">Quitar de su ruta</button>` : html`<button class="btn btn-soft btn-sm" type="button" data-ov="clear" data-no="${s.step_no}">Quitar el repaso</button>`}`
                : html`<button class="btn btn-soft btn-sm" type="button" data-ov="in" data-no="${s.step_no}">Incluir en su ruta (repaso)</button>`}
                ${s.url ? html`<a class="btn btn-soft btn-sm" href="${s.url}" target="_blank" rel="noopener">Lección ↗</a>` : ""}
              </div>
            </div>
          </div>`;
        })}</div>`);
      $("#sp-preset", b).addEventListener("change", (e) => { if (e.target.value) setEntry(Number(e.target.value)); });
      $("#sp-entry", b).addEventListener("change", (e) => setEntry(Number(e.target.value)));
    }
    async function setEntry(no) {
      try {
        await q((c) => c.from("sms_students").update({ route_entry_step: no, route_overrides: {} }).eq("id", sid));
        stu.route_entry_step = no; stu.route_overrides = {};
        toast("Punto de entrada actualizado.", "ok", 2000);
        reloadAndPaint();
      } catch (e) { toast(apiErrorText(e), "err"); }
    }

    function spHorario(b, a) {
      const R = D.recent.filter((x) => x.student_id === sid && new Date(x.starts_at) > new Date() && ACTIVE.includes(x.status));
      mount(b, html`
        ${a.schedules.length ? html`<div class="rows">${a.schedules.map((x) => {
          const nextOf = R.filter((y) => y.schedule_id === x.id);
          return html`<div class="row" style="--cols: 1.4fr 1.4fr auto">
            <span class="name">${DOW[x.weekday]} · ${x.start_time.slice(0, 5)}–${timeOf(minsOf(x.start_time.slice(0, 5)) + x.minutes)}<span class="sub">${x.minutes} min${x.channel ? " · " + label("channel", x.channel) : ""}</span></span>
            <span class="small">Desde ${d(x.valid_from + "T12:00:00")}${x.valid_until ? " hasta " + d(x.valid_until + "T12:00:00") : " · sin fin"}<span class="sub">${nextOf.length} clases agendadas${nextOf[0] ? " · próxima " + d(nextOf[0].starts_at) : ""}</span></span>
            <button class="btn btn-soft btn-sm" type="button" data-stopsc="${x.id}">Detener</button>
          </div>`;
        })}</div>` : html`<div class="empty-state">Sin horario semanal. Agenda sus días y hora fija de clase.</div>`}
        <div class="btn-row" style="margin-top:12px"><button class="btn btn-primary btn-sm" type="button" data-sp-new>+ Agendar clases</button></div>
        <p class="small muted">Para cambiar la hora de un horario: deténlo y agenda uno nuevo. Para mover una sola clase, arrástrala en el calendario o ábrela y usa “Mover”.</p>`);
    }

    function spClases(b) {
      const mine = D.recent.filter((x) => x.student_id === sid && new Date(x.starts_at) <= new Date()).reverse().slice(0, 40);
      mount(b, mine.length ? html`<ul class="timeline">${mine.map((x) => {
        const n = D.notes[x.id] || {};
        return html`<li class="k-booking"><span class="tdot" style="background:${x.status === "completed" ? "var(--ok)" : x.status === "no_show" ? "var(--err)" : "var(--orange)"}"></span><div>
          <b>${d(x.starts_at)} · ${hm(x.starts_at)}</b> ${badge("booking", x.status)}
          ${n.step_no ? html`<span class="small muted" style="display:block">Paso ${n.step_no} · ${stepTitle(n.step_no)}</span>` : ""}
          ${n.covered ? html`<p class="small" style="margin:2px 0"><b>Vimos:</b> ${n.covered}</p>` : ""}
          ${n.homework ? html`<p class="small" style="margin:2px 0"><b>Tarea:</b> ${n.homework}</p>` : ""}
          ${n.note ? html`<p class="small" style="margin:2px 0"><b>Nota:</b> ${n.note}</p>` : ""}
          <button class="btn btn-soft btn-sm" type="button" data-openbk="${x.id}" style="margin-top:4px">${n.covered ? "Ver / editar" : "Agregar notas"}</button>
        </div></li>`;
      })}</ul>` : html`<div class="empty-state">Sin clases en los últimos meses.</div>`);
    }

    box.addEventListener("click", async (e) => {
      const tb = e.target.closest("[data-sptab]");
      if (tb) { cur = tb.dataset.sptab; return repaint(); }
      const tg = e.target.closest("[data-cktoggle]");
      if (tg) {
        const no = Number(tg.dataset.cktoggle), ck = tg.closest(".ck"), isOpen = ck.classList.toggle("open");
        tg.setAttribute("aria-expanded", String(isOpen));
        openSteps.delete(no); openSteps.delete(-no);
        openSteps.add(isOpen ? no : -no);
        return;
      }
      if (e.target.closest("[data-close-go]")) { dlg.close(); dlg.remove(); return; }
      if (e.target.closest("[data-sp-new]")) { dlg.close(); dlg.remove(); return newClassDialog({ student: stu }); }
      if (e.target.closest("[data-copy]")) return copySummary(sid);
      const qs = e.target.closest("[data-quickstep]");
      if (qs && (qs.tagName === "BUTTON" || qs.checked)) {
        try { await setStep(sid, Number(qs.dataset.quickstep), true); toast(`Paso ${qs.dataset.quickstep} completo.`, "ok", 1800); reloadAndPaint(); } catch (err) { toast(apiErrorText(err), "err"); }
        return;
      }
      const qi = e.target.closest("[data-quickitem]");
      if (qi && qi.checked) {
        try { await q((c) => c.from("sms_item_progress").upsert({ student_id: sid, item_id: qi.dataset.quickitem }, { onConflict: "student_id,item_id", ignoreDuplicates: true })); toast("Punto logrado.", "ok", 1500); reloadAndPaint(); } catch (err) { toast(apiErrorText(err), "err"); }
        return;
      }
      const ov = e.target.closest("[data-ov]");
      if (ov) {
        const o = { ...(stu.route_overrides || {}) };
        if (ov.dataset.ov === "clear") delete o[ov.dataset.no]; else o[ov.dataset.no] = ov.dataset.ov;
        try { await q((c) => c.from("sms_students").update({ route_overrides: o }).eq("id", sid)); stu.route_overrides = o; toast("Ruta actualizada.", "ok", 1500); reloadAndPaint(); } catch (err) { toast(apiErrorText(err), "err"); }
        return;
      }
      const up = e.target.closest("[data-upto]");
      if (up) {
        const no = Number(up.dataset.upto);
        const ok = await confirmDialog({ title: "Marcar hasta aquí", text: `Se marcan como completos todos los pasos de su ruta hasta el ${no}, con sus puntos.`, confirmLabel: "Marcar" });
        if (!ok) return;
        try {
          const a = info(sid);
          for (const s of a.route.filter((r) => r.step_no <= no)) {
            if (((D.prog[sid] || {})[s.step_no] || {}).status !== "completed") await setStep(sid, s.step_no, true);
            const its = (D.itemsBy[s.step_no] || []).map((it) => ({ student_id: sid, item_id: it.id }));
            if (its.length) await q((c) => c.from("sms_item_progress").upsert(its, { onConflict: "student_id,item_id", ignoreDuplicates: true }));
          }
          toast("Listo.", "ok"); reloadAndPaint();
        } catch (err) { toast(apiErrorText(err), "err"); }
        return;
      }
      const sc = e.target.closest("[data-stopsc]");
      if (sc) { dlg.close(); dlg.remove(); return stopSchedule(D.schedules.find((x) => x.id === sc.dataset.stopsc)); }
      const ob = e.target.closest("[data-openbk]");
      if (ob) {
        let bk = D.range.find((x) => x.id === ob.dataset.openbk);
        if (!bk) { const r = D.recent.find((x) => x.id === ob.dataset.openbk); bk = r ? { ...r, full_name: stu.full_name, whatsapp: stu.whatsapp } : null; }
        dlg.close(); dlg.remove();
        return classDialog(bk);
      }
    });
    box.addEventListener("change", async (e) => {
      const sb = e.target.closest("[data-stepbox]");
      if (sb) { try { await setStep(sid, Number(sb.dataset.stepbox), sb.checked); toast(`Paso ${sb.dataset.stepbox}: ${sb.checked ? "completo" : "pendiente"}.`, "ok", 1500); reloadAndPaint(); } catch (err) { toast(apiErrorText(err), "err"); } return; }
      const ib = e.target.closest("[data-itembox]");
      if (ib) {
        try {
          if (ib.checked) await q((c) => c.from("sms_item_progress").upsert({ student_id: sid, item_id: ib.dataset.itembox }, { onConflict: "student_id,item_id", ignoreDuplicates: true }));
          else await q((c) => c.from("sms_item_progress").delete().eq("student_id", sid).eq("item_id", ib.dataset.itembox));
          reloadAndPaint();
        } catch (err) { toast(apiErrorText(err), "err"); }
      }
    });
    repaint();
  }

  function copySummary(sid) {
    const stu = D.byId[sid], a = info(sid);
    const lastN = a.lastClass ? D.notes[a.lastClass.id] : null;
    let t = `📋 ${stu.full_name} — entró ${a.entry}\n${a.pct}% de su ruta (${a.stepsDone}/${a.stepsTotal} pasos)\nVa en: ${a.cur ? `Paso ${a.cur.step_no} · ${a.cur.title}` : "ruta completa"}\n`;
    t += `Última clase: ${a.lastClass ? d(a.lastClass.starts_at) + " (" + relative(a.lastClass.starts_at) + ")" : "sin registro"}\n`;
    if (lastN && lastN.covered) t += `Vimos: ${lastN.covered}\n`;
    if (lastN && lastN.homework) t += `Tarea: ${lastN.homework}\n`;
    if (a.gaps.length) t += `\nPendiente de lo ya visto:\n` + a.gaps.map((g) => "• " + (g.kind === "item" ? `${g.item.text} (paso ${g.step.step_no})` : `Paso ${g.step.step_no} ${g.step.title} sin cerrar`)).join("\n") + "\n";
    if (a.pendingNow.length) t += `\nPara cerrar el paso actual:\n` + a.pendingNow.map((it) => "• " + it.text).join("\n");
    navigator.clipboard.writeText(t.trim()).then(() => toast("Resumen copiado.", "ok", 1800), () => toast("No se pudo copiar.", "err"));
  }

  /* ================= RUTA Y PUNTOS ================= */
  function paintRuta(body) {
    body = freshen(body);
    const ro = !S.isAdmin;
    const presets = entryPresets(S.settings);
    mount(body, html`
      <section class="panel">
        <h2>Niveles de entrada</h2>
        <p class="small muted" style="margin-top:-6px">Cada nivel indica en qué paso empieza la ruta de quien entra con ese nivel. Los pasos anteriores quedan exentos para esa persona.</p>
        <div id="presets">${presets.map((p, i) => html`<div class="preset-row" data-i="${i}">
          <input class="input" data-k="label" maxlength="40" value="${p.label}" ${raw(ro ? "disabled" : "")} aria-label="Nombre del nivel">
          <select class="input" data-k="step" ${raw(ro ? "disabled" : "")} aria-label="Paso de inicio">${selectOptions(steps().map((s) => ({ value: s.step_no, label: `Empieza en ${s.step_no} · ${s.title}` })), p.step)}</select>
          ${ro ? "" : html`<button class="btn btn-soft btn-sm" type="button" data-delpreset="${i}" aria-label="Quitar nivel">✕</button>`}
        </div>`)}</div>
        ${ro ? html`<p class="small muted">Solo un administrador cambia los niveles.</p>` : html`<div class="btn-row" style="margin-top:10px">
          <button class="btn btn-soft btn-sm" type="button" data-addpreset>+ Nivel</button>
          <button class="btn btn-dark btn-sm" type="button" data-savepresets>Guardar niveles</button></div>`}
      </section>
      <section class="panel">
        <h2>Puntos de cada paso <span class="spacer"></span><span class="small muted">${D.items.length} puntos</span></h2>
        <p class="small muted" style="margin-top:-6px">Lo que el estudiante debe saber o hacer antes de cerrar cada paso. Se marcan en el checklist de cada estudiante y en cada clase. El título y contenido de los pasos se editan en Ajustes → Ruta de aprendizaje.</p>
        <div class="steps">${steps().map((s) => {
          const its = D.itemsBy[s.step_no] || [];
          return html`<details class="ck"><summary><span class="no">${s.step_no}</span><span class="ck-t">${s.title}<span class="sub">${its.length} punto${its.length === 1 ? "" : "s"}</span></span></summary>
            <div class="ck-body">
              ${its.map((it) => html`<div class="item-row"><span>• ${it.text}</span>${ro ? "" : html`<button class="link-btn" type="button" data-edititem="${it.id}">Editar</button><button class="link-btn danger" type="button" data-delitem="${it.id}">Quitar</button>`}</div>`)}
              ${ro ? "" : html`<form class="item-add" data-additem="${s.step_no}"><input class="input" name="text" maxlength="300" placeholder="Nuevo punto, ej.: usa he/she/it con -s en presente" aria-label="Nuevo punto del paso ${s.step_no}"><button class="btn btn-soft btn-sm" type="submit">Agregar</button></form>`}
            </div></details>`;
        })}</div>
      </section>`);
    let draft = presets.map((p) => ({ ...p }));
    body.addEventListener("input", (e) => {
      const r = e.target.closest(".preset-row");
      if (r) draft[Number(r.dataset.i)][e.target.dataset.k] = e.target.dataset.k === "step" ? Number(e.target.value) : e.target.value;
    });
    body.addEventListener("change", (e) => {
      const r = e.target.closest(".preset-row");
      if (r) draft[Number(r.dataset.i)][e.target.dataset.k] = e.target.dataset.k === "step" ? Number(e.target.value) : e.target.value;
    });
    body.addEventListener("submit", async (e) => {
      const f = e.target.closest("[data-additem]");
      if (!f) return;
      e.preventDefault();
      const text = f.elements.text.value.trim();
      if (!text) return;
      const no = Number(f.dataset.additem);
      try {
        await q((c) => c.from("sms_step_items").insert({ step_no: no, text, sort: (D.itemsBy[no] || []).length + 1 }));
        toast("Punto agregado.", "ok", 1500);
        await loadTracking();
        paintRuta(B());
        const det = $$(".ck", B()).find((x) => x.querySelector(`[data-additem="${no}"]`));
        if (det) { det.open = true; det.querySelector("input").focus(); }
      } catch (err) { toast(apiErrorText(err), "err"); }
    });
    body.addEventListener("click", async (e) => {
      if (e.target.closest("[data-addpreset]")) { draft.push({ label: "Nuevo nivel", step: (steps()[0] || {}).step_no || 1 }); S.settings.route_entry_presets = draft; return paintRuta(B()); }
      const dp = e.target.closest("[data-delpreset]");
      if (dp) { draft.splice(Number(dp.dataset.delpreset), 1); S.settings.route_entry_presets = draft; return paintRuta(B()); }
      if (e.target.closest("[data-savepresets]")) {
        const clean = draft.filter((p) => String(p.label || "").trim()).map((p) => ({ label: String(p.label).trim().slice(0, 40), step: Number(p.step) }));
        try { S.settings = await rpc("sms_update_settings", { p_patch: { route_entry_presets: clean } }); toast("Niveles guardados.", "ok"); paintRuta(B()); }
        catch (err) { toast(apiErrorText(err), "err"); }
        return;
      }
      const ei = e.target.closest("[data-edititem]");
      if (ei) {
        const it = D.items.find((x) => x.id === ei.dataset.edititem);
        openDialog({
          title: `Editar punto · paso ${it.step_no}`,
          body: html`<div class="field"><label for="it-t">Punto</label><textarea class="input" id="it-t" name="text" maxlength="300">${it.text}</textarea></div>`,
          onSubmit: async (fm) => {
            const t = fm.elements.text.value.trim();
            if (!t) throw userError("Escribe el punto.");
            await q((c) => c.from("sms_step_items").update({ text: t }).eq("id", it.id));
            await loadTracking(); paintRuta(B());
          }
        });
        return;
      }
      const di = e.target.closest("[data-delitem]");
      if (di) {
        const ok = await confirmDialog({ title: "Quitar punto", text: "Se quita de la ruta de todos los estudiantes (también lo que ya tenían marcado en ese punto).", confirmLabel: "Quitar", danger: true });
        if (!ok) return;
        try { await q((c) => c.from("sms_step_items").update({ active: false }).eq("id", di.dataset.delitem)); await loadTracking(); paintRuta(B()); }
        catch (err) { toast(apiErrorText(err), "err"); }
      }
    });
  }

  /* ================= eventos generales ================= */
  el.addEventListener("click", (e) => {
    const tb = e.target.closest("[data-tab]");
    if (tb && tb.closest(".cl-top")) { st.tab = tb.dataset.tab; return paint(); }
    if (e.target.closest("[data-new]")) return newClassDialog({ date: st.mode === "day" ? st.anchor : null });
    const mb = e.target.closest("[data-mode]");
    if (mb) { st.mode = mb.dataset.mode; return refresh({ tracking: false }); }
    const sb = e.target.closest("[data-step]");
    if (sb && sb.closest(".cl-nav")) {
      const n = Number(sb.dataset.step);
      if (st.mode === "month") { const [y, m] = parts(st.anchor); const nm = new Date(Date.UTC(y, m - 1 + n, 1)); st.anchor = nm.toISOString().slice(0, 10); }
      else st.anchor = addDays(st.anchor, n * (st.mode === "day" ? 1 : 7));
      return refresh({ tracking: false });
    }
    if (e.target.closest("[data-today]")) { st.anchor = todayKey(); return refresh({ tracking: false }); }
  });

  /* ================= arranque ================= */
  try {
    await rpc("sms_class_extend");
  } catch (e) {
    if (/schema cache|does not exist|Could not find|PGRST20[25]|42883|42P01/i.test(e.message || "")) D.schemaOld = true;
  }
  if (!D.schemaOld) {
    try { await loadTracking(); await loadRange(); }
    catch (e) {
      if (/schema cache|does not exist|Could not find|PGRST20[25]|42P01|42703/i.test(e.message || "")) D.schemaOld = true;
      else throw e;
    }
  }
  if (!ctx.isCurrent()) return;
  paint();
  if (params.s && D.byId[params.s]) studentPanel(params.s, params.st || "donde");
  if (params.nuevo) newClassDialog({ student: D.byId[params.nuevo] || null });
}
