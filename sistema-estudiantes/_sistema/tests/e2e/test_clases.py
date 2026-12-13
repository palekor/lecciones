"""
Pruebas E2E de la v1.5: Clases (calendario interactivo, horarios semanales,
notas de clase, punto de entrada y checklist con puntos por paso).
Correr después de las demás E2E sobre la misma base.
Uso: BASE=http://127.0.0.1:8787 ANON_KEY=... SHOTS=/ruta python3 test_clases.py
"""
import os, subprocess, datetime
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://127.0.0.1:8787")
PAGES = BASE + "/lecciones/sistema-estudiantes"
ANON = os.environ["ANON_KEY"]
SHOTS = os.environ.get("SHOTS", "/tmp")
PSQL = ["psql", "-h", "127.0.0.1", "-p", os.environ.get("PGPORT", "54329"), "-U", "postgres", "-d", "smstest", "-At", "-c"]
sql = lambda q: subprocess.check_output(PSQL + [q]).decode().strip()
INIT = "window.SMS_CONFIG = { supabaseUrl: '%s', supabaseKey: '%s', sdkUrl: '%s/sdk/supabase.js', sdkIntegrity: '%s', prospectsPopup: false };" % (BASE, ANON, BASE, os.environ.get("SDK_SRI", ""))

results = []
def check(cond, name):
    results.append((bool(cond), name)); print(("PASS: " if cond else "FAIL: ") + name)

IGNORED = ("fonts", "net::ERR_FAILED", "WebSocket", "realtime")
def ctx_page(browser, mobile=False):
    ctx = browser.new_context(viewport={"width": 390, "height": 844} if mobile else {"width": 1366, "height": 900},
                              locale="es-CO", timezone_id="America/Bogota")
    ctx.add_init_script(INIT)
    ctx.route("**/fonts.g*/**", lambda r: r.abort())
    page = ctx.new_page()
    errs = []
    page.on("pageerror", lambda e: errs.append("PAGEERROR " + str(e)))
    page.on("console", lambda m: errs.append(m.text) if m.type == "error" and not any(x in m.text for x in IGNORED) else None)
    page.on("dialog", lambda d: d.dismiss())
    return ctx, page, errs

def login(page, email):
    page.goto(PAGES + "/admin/")
    page.wait_for_selector("#login:not([hidden])")
    page.fill("#login-email-input", email)
    page.click("#login-email button[type=submit]")
    page.wait_for_selector("#login-code:not([hidden])")
    page.fill("#login-code-input", "123456")
    page.click("#login-code button[type=submit]")
    page.wait_for_selector("#shell:not([hidden])")

def goto(page, h):
    page.goto(PAGES + "/admin/" + h)
    page.wait_for_selector("#cl-body", timeout=15000)
    page.wait_for_timeout(400)

# Datos de prueba
sql("""insert into public.sms_students (full_name, email, status, whatsapp) values
  ('Laura Calendario', 'laura.cal@correo.com', 'active', '+573005550001'),
  ('Mateo Calendario', 'mateo.cal@correo.com', 'active', null)
  on conflict (email) do nothing""")
LAURA = sql("select id from sms_students where email='laura.cal@correo.com'")
MATEO = sql("select id from sms_students where email='mateo.cal@correo.com'")
TODAY = sql("select (now() at time zone 'America/Bogota')::date")
YDAY = sql("select (now() at time zone 'America/Bogota')::date - 1")
# Una clase de ayer, confirmada y sin marcar
sql(f"""insert into public.sms_bookings (student_id, starts_at, ends_at, status, session_type, origin)
  values ('{LAURA}', ('{YDAY}'::date + time '10:00') at time zone 'America/Bogota', ('{YDAY}'::date + time '11:00') at time zone 'America/Bogota', 'confirmed', 'class', 'admin')""")

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx, page, errs = ctx_page(browser)
    login(page, "profgermandario@gmail.com")

    # ---------------------------------------------------- navegación
    check(page.locator("#nav a[href='#/clases']").count() == 1, "Clases aparece en el menú")
    goto(page, "#/clases")
    check(page.locator(".cw").count() == 1 and page.locator(".cw-col").count() == 7, "calendario semanal con 7 columnas de horas")

    # ---------------------------------------------------- agendar horario semanal
    page.click("[data-new]")
    page.wait_for_selector("dialog[open] #pick-q")
    page.fill("dialog[open] #pick-q", "Laura Calen")
    page.wait_for_selector("dialog[open] #pick-list button[data-id]")
    page.click("dialog[open] #pick-list button[data-id]")
    page.click("dialog[open] .daypick label[title='Lunes']")
    page.click("dialog[open] .daypick label[title='Miércoles']")
    page.click("dialog[open] [data-time='18:00']")
    page.click("dialog[open] [data-tadj='15']")
    page.select_option("dialog[open] select[name=until]", "8")
    summary = page.inner_text("dialog[open] #nc-sum")
    check("Lunes, Miércoles" in summary and "18:15–19:15" in summary and "8 semanas" in summary, "el resumen en vivo dice días, horas y duración")
    page.screenshot(path=f"{SHOTS}/clases-nuevo.png")
    n_out = int(sql("select count(*) from sms_outbox"))
    page.click("dialog[open] [data-submit]")
    page.wait_for_selector("dialog[open]", state="detached")
    page.wait_for_timeout(800)
    check(sql(f"select count(*) from sms_class_schedules where student_id='{LAURA}' and active") == "2", "se crean 2 horarios (lunes y miércoles)")
    nb = int(sql(f"select count(*) from sms_bookings where student_id='{LAURA}' and schedule_id is not null and status='confirmed'"))
    check(14 <= nb <= 16, f"se agendan ~16 clases en 8 semanas ({nb})")
    check(sql(f"select bool_and(to_char(starts_at at time zone 'America/Bogota','HH24:MI')='18:15') from sms_bookings where student_id='{LAURA}' and schedule_id is not null") == "t", "a las 18:15 hora del negocio")
    check(int(sql("select count(*) from sms_outbox")) == n_out, "agendar el horario no llena Mensajes de confirmaciones")

    # ---------------------------------------------------- ver la semana de la primera clase y arrastrar
    first = sql(f"select (min(starts_at) at time zone 'America/Bogota')::date from sms_bookings where student_id='{LAURA}' and schedule_id is not null")
    goto(page, f"#/clases?v=week&d={first}")
    blocks = page.locator(".cb.movable", has_text="Laura")
    check(blocks.count() >= 1 and "Laura" in blocks.first.inner_text(), "las clases aparecen en el calendario con nombre")
    check("%" in blocks.first.inner_text(), "cada clase muestra el % de avance")
    page.screenshot(path=f"{SHOTS}/clases-semana.png", full_page=True)
    bid = blocks.first.get_attribute("data-bk")
    blocks.first.evaluate("e => e.scrollIntoView({ block: 'center' })")
    box = blocks.first.bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + 10)
    page.mouse.down()
    for i in range(1, 9):
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + 10 + i * 15)
    page.mouse.up()
    page.wait_for_selector("dialog[open] [data-submit]")
    check("Mover clase" in page.inner_text("dialog[open] header"), "arrastrar una clase pide confirmación")
    page.click("dialog[open] [data-submit]")
    page.wait_for_timeout(1000)
    moved = sql(f"select to_char(starts_at at time zone 'America/Bogota','HH24:MI') from sms_bookings where id='{bid}'")
    check(moved == "20:15", f"la clase quedó 2 horas después ({moved})")
    check(sql(f"select count(*) from sms_outbox where booking_id='{bid}' and kind='booking_rescheduled'") == "1", "mover una clase prepara el aviso de reprogramación")
    check(sql(f"select count(*) from sms_bookings where student_id='{LAURA}' and schedule_id is not null and status='confirmed'") == str(nb), "el horario no vuelve a crear la clase movida")

    # ---------------------------------------------------- tocar un espacio vacío abre "Agendar" con día y hora
    page.evaluate("window.scrollTo(0, 0)")
    col = page.locator(".cw-col").nth(4)
    cb = col.bounding_box()
    page.mouse.click(cb["x"] + cb["width"] / 2, cb["y"] + 60 * 2 + 5)
    page.wait_for_selector("dialog[open] #nc-time")
    t = page.input_value("dialog[open] #nc-time")
    check(page.locator("dialog[open] .daypick input[value='5']").is_checked() and t.endswith(":00"), f"tocar el viernes abre Agendar con ese día y la hora tocada ({t})")
    page.click("dialog[open] [data-close]")

    # ---------------------------------------------------- Ruta y puntos: agregar puntos al paso 1 y 10
    goto(page, "#/clases?t=ruta")
    det = page.locator("details.ck").nth(0)
    det.locator("summary").click()
    det.locator("[data-additem] input").fill("Usa I, you, he, she, it sin dudar")
    det.locator("[data-additem] button").click()
    page.wait_for_timeout(700)
    det = page.locator("details.ck").nth(0)
    det.locator("[data-additem] input").fill("Distingue he y she al hablar")
    det.locator("[data-additem] button").click()
    page.wait_for_timeout(700)
    check(sql("select count(*) from sms_step_items where step_no=1 and active") == "2", "se agregan puntos a un paso")
    page.locator(".preset-row").nth(3).locator("input").fill("B1− intermedio")
    page.click("[data-savepresets]")
    page.wait_for_timeout(700)
    check("B1− intermedio" in sql("select data->'route_entry_presets'->3->>'label' from sms_settings"), "se guardan los niveles de entrada")

    # ---------------------------------------------------- clase de ayer: asistió + notas + puntos
    goto(page, f"#/clases?v=day&d={YDAY}")
    page.locator(".cb", has_text="Laura").first.click()
    page.wait_for_selector("dialog[open] [data-st='completed']")
    page.click("dialog[open] [data-st='completed']")
    page.wait_for_timeout(600)
    check(sql(f"select status from sms_bookings where student_id='{LAURA}' and schedule_id is null order by starts_at limit 1") == "completed", "✓ Asistió marca la clase como realizada")
    page.select_option("dialog[open] select[name=step_no]", "1")
    page.wait_for_selector("dialog[open] [data-item]")
    page.locator("dialog[open] .check-line").first.click()
    page.fill("dialog[open] textarea[name=covered]", "Pronombres sujeto con ejemplos del trabajo")
    page.fill("dialog[open] textarea[name=homework]", "10 frases con he/she")
    page.click("dialog[open] [data-submit]")
    page.wait_for_selector("dialog[open]", state="detached")
    page.wait_for_timeout(600)
    check(sql(f"select covered from sms_class_notes where student_id='{LAURA}'") == "Pronombres sujeto con ejemplos del trabajo", "las notas de la clase se guardan")
    check(sql(f"select count(*) from sms_item_progress where student_id='{LAURA}'") == "1", "el punto marcado en la clase queda logrado")

    # ---------------------------------------------------- vista Mes
    goto(page, f"#/clases?v=month&d={first}")
    check(page.locator(".cm-d").count() == 42 and page.locator(".cm-c").count() >= 4, "vista Mes con los días y las clases")
    page.screenshot(path=f"{SHOTS}/clases-mes.png", full_page=True)
    page.locator(".cm-d.has").first.click(position={"x": 5, "y": 5})
    page.wait_for_timeout(600)
    check("v=day" in page.url, "tocar un día del mes abre ese día")

    # ---------------------------------------------------- Seguimiento + panel del estudiante
    goto(page, "#/clases?t=seg")
    row = page.locator("[data-open-seg='%s']" % LAURA)
    check(row.count() == 1 and "%" in row.inner_text(), "Seguimiento lista a la estudiante con su %")
    row.click()
    page.wait_for_selector("dialog[open] #sp")
    check("retomar aquí" in page.inner_text("dialog[open]").lower() and "Pronombres sujeto" in page.inner_text("dialog[open]"), "Dónde va: paso actual y nota de la última clase")
    page.click("dialog[open] [data-sptab='check']")
    page.wait_for_selector("dialog[open] #sp-preset")
    page.select_option("dialog[open] #sp-preset", "10")
    page.wait_for_timeout(900)
    check(sql(f"select route_entry_step from sms_students where id='{LAURA}'") == "10", "elegir B1− fija su ruta desde el paso 10")
    check(page.locator("dialog[open] .ck.out").count() == 9, "los 9 pasos anteriores quedan exentos")
    page.locator("dialog[open] .ck.out [data-cktoggle='7']").click()
    page.locator("dialog[open] [data-ov='in'][data-no='7']").click()
    page.wait_for_timeout(900)
    check(sql(f"select route_overrides->>'7' from sms_students where id='{LAURA}'") == "in", "incluir el paso 7 como repaso")
    page.locator("dialog[open] [data-stepbox='7']").check()
    page.wait_for_timeout(900)
    check(sql(f"select status from sms_progress where student_id='{LAURA}' and step_no=7") == "completed", "marcar un paso desde el checklist")
    page.screenshot(path=f"{SHOTS}/clases-checklist.png", full_page=True)
    page.click("dialog[open] [data-sptab='horario']")
    page.wait_for_selector("dialog[open] [data-stopsc]")
    check(page.locator("dialog[open] [data-stopsc]").count() == 2, "Horario muestra los 2 horarios semanales")
    page.locator("dialog[open] [data-stopsc]").first.click()
    page.wait_for_selector("dialog[open] [data-submit]")
    n_out = int(sql("select count(*) from sms_outbox"))
    page.click("dialog[open] [data-submit]")
    page.wait_for_timeout(1000)
    check(sql(f"select count(*) from sms_class_schedules where student_id='{LAURA}' and active") == "1", "detener un horario")
    check(int(sql("select count(*) from sms_outbox")) == n_out, "detener no llena Mensajes")

    # ---------------------------------------------------- una sola vez (Mateo)
    goto(page, "#/clases")
    page.click("[data-new]")
    page.fill("dialog[open] #pick-q", "Mateo Calen")
    page.wait_for_selector("dialog[open] #pick-list button[data-id]")
    page.click("dialog[open] #pick-list button[data-id]")
    page.click("dialog[open] .seg2 label:nth-child(2)")
    tomorrow = sql("select (now() at time zone 'America/Bogota')::date + 1")
    page.fill("dialog[open] input[name=date]", tomorrow)
    page.fill("dialog[open] #nc-time", "07:30")
    page.click("dialog[open] [data-submit]")
    page.wait_for_timeout(900)
    check(sql(f"select count(*) from sms_bookings where student_id='{MATEO}' and status='confirmed'") == "1", "agendar una sola clase")

    # ---------------------------------------------------- Estudiantes muestra el % de su ruta
    page.goto(PAGES + "/admin/#/estudiantes")
    page.wait_for_selector(".row.clickable")
    page.wait_for_timeout(800)
    txt = page.inner_text("#rows")
    check("Entró B1−" in txt or "Entró B1− intermedio".split(" ")[0] in txt, "Estudiantes muestra el punto de entrada y el % de la ruta")
    check(not errs, f"sin errores de JavaScript en Clases (escritorio): {errs[:3]}")
    ctx.close()

    # ---------------------------------------------------- celular
    ctx, page, errs = ctx_page(browser, mobile=True)
    login(page, "profgermandario@gmail.com")
    check(page.locator("#tabbar a[href='#/clases']").count() == 1, "Clases está en la barra inferior del celular")
    goto(page, f"#/clases?v=week&d={first}")
    check(page.locator(".cl-strip button").count() == 7 and page.locator(".cl-card", has_text="Laura").count() >= 1, "celular: tira de días y tarjetas de clase")
    page.screenshot(path=f"{SHOTS}/clases-celular.png", full_page=True)
    page.locator(".cl-card-main").first.click()
    page.wait_for_selector("dialog[open] textarea[name=covered]")
    check(True, "celular: tocar una clase abre su detalle")
    page.click("dialog[open] [data-close]")
    check(not errs, f"sin errores de JavaScript en Clases (celular): {errs[:3]}")
    ctx.close()
    browser.close()

ok = sum(1 for r in results if r[0])
print(f"\n{ok}/{len(results)} pruebas E2E de clases OK" if ok == len(results) else f"\n{ok}/{len(results)} — HAY FALLAS")
