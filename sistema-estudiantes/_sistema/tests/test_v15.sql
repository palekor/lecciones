-- =====================================================================
-- Pruebas de la v1.5 (calendario de clases semanales y seguimiento).
-- Se ejecutan después de las anteriores sobre la misma base.
-- =====================================================================
\set QUIET on
set client_min_messages = warning;

create or replace function pg_temp.ok(cond boolean, name text) returns void language plpgsql as $$
begin
  if cond is distinct from true then raise exception 'FAIL: %', name; end if;
  raise warning 'PASS: %', name;
end $$;
create temporary table t15 (k text primary key, v text);
grant all on t15 to anon, authenticated;
create or replace function pg_temp.put(k text, v text) returns void language sql as $$
  insert into t15 values (k, v) on conflict (k) do update set v = excluded.v;
$$;
create or replace function pg_temp.get(k text) returns text language sql as $$ select v from t15 where t15.k = $1 $$;

reset role;
insert into public.sms_students (full_name, email, status, whatsapp) values
  ('Ana Semanal', 'ana.clases@correo.com', 'active', '+573001112233'),
  ('Beto Choque', 'beto.clases@correo.com', 'active', null),
  ('Ana Duplicada', 'ana.dup.clases@correo.com', 'active', null);
select pg_temp.put('ana',  (select id::text from public.sms_students where email = 'ana.clases@correo.com'));
select pg_temp.put('beto', (select id::text from public.sms_students where email = 'beto.clases@correo.com'));
select pg_temp.put('dup',  (select id::text from public.sms_students where email = 'ana.dup.clases@correo.com'));
-- Fecha base: el próximo lunes (en la zona del negocio) a 3 semanas, para no depender del día de hoy.
select pg_temp.put('mon', ((now() at time zone 'America/Bogota')::date
  + ((8 - extract(isodow from (now() at time zone 'America/Bogota')::date)::int) % 7) + 14)::text);

do $$ begin
  perform pg_temp.ok((select bool_and(relrowsecurity) from pg_class where relname in
    ('sms_class_schedules','sms_class_notes','sms_step_items','sms_item_progress')), 'RLS activo en las tablas nuevas');
  perform pg_temp.ok(not has_table_privilege('anon', 'public.sms_class_schedules', 'select')
                 and not has_table_privilege('anon', 'public.sms_class_notes', 'select')
                 and not has_table_privilege('anon', 'public.sms_item_progress', 'select'), 'anon no lee horarios, notas ni puntos');
  perform pg_temp.ok(not has_function_privilege('anon', 'public.sms_class_generate(uuid, date)', 'execute')
                 and not has_function_privilege('anon', 'public.sms_class_stop(uuid, date)', 'execute'), 'anon no ejecuta funciones de clases');
  perform pg_temp.ok((select prosecdef from pg_proc where proname = 'sms__class_generate')
                 and (select proconfig::text like '%search_path%' from pg_proc where proname = 'sms__class_generate'), 'generador con search_path fijo');
end $$;

-- Intruso (autenticado pero sin equipo): nada.
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', false);
do $$ declare failed boolean := false; begin
  perform pg_temp.ok((select count(*) from public.sms_class_schedules) = 0, 'intruso no ve horarios');
  begin perform public.sms_class_extend(); exception when others then failed := true; end;
  perform pg_temp.ok(failed, 'intruso no puede agendar');
end $$;

-- Equipo (rol staff): crea horarios y genera sesiones.
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', false);
do $$ declare r jsonb; sid uuid; n_out int; begin
  n_out := (select count(*) from public.sms_outbox);
  insert into public.sms_class_schedules (student_id, weekday, start_time, minutes, valid_from, valid_until, channel)
  values (pg_temp.get('ana')::uuid, 1, '19:00', 60, pg_temp.get('mon')::date, pg_temp.get('mon')::date + 21, 'meet')
  returning id into sid;
  perform pg_temp.put('sch', sid::text);
  r := public.sms_class_generate(sid, pg_temp.get('mon')::date + 60);
  perform pg_temp.ok((r->>'created')::int = 4, 'lunes 19:00 durante 4 semanas: 4 sesiones (hasta valid_until)');
  perform pg_temp.ok((select count(*) from public.sms_bookings where schedule_id = sid and status = 'confirmed' and session_type = 'class') = 4, 'sesiones confirmadas de tipo clase');
  perform pg_temp.ok((select bool_and(extract(isodow from (starts_at at time zone 'America/Bogota')) = 1
                                  and to_char(starts_at at time zone 'America/Bogota', 'HH24:MI') = '19:00'
                                  and ends_at - starts_at = interval '60 minutes')
                      from public.sms_bookings where schedule_id = sid), 'día, hora (zona del negocio) y duración correctos');
  perform pg_temp.ok((select count(*) from public.sms_outbox) = n_out, 'un lote de clases no llena Mensajes de confirmaciones');
  perform pg_temp.ok((select count(*) from public.sms_activity where student_id = pg_temp.get('ana')::uuid and kind = 'booking') = 1,
                     'una sola nota en el historial por lote');
  r := public.sms_class_generate(sid, pg_temp.get('mon')::date + 60);
  perform pg_temp.ok((r->>'created')::int = 0, 'regenerar no duplica');
end $$;

-- Cruces y días bloqueados se saltan (y se informan).
reset role;
insert into public.sms_availability_exceptions (on_date, kind, note) values ((pg_temp.get('mon')::date + 2), 'block', 'Festivo');
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', false);
do $$ declare r jsonb; sid uuid; begin
  insert into public.sms_class_schedules (student_id, weekday, start_time, minutes, valid_from, valid_until)
  values (pg_temp.get('beto')::uuid, 1, '19:30', 60, pg_temp.get('mon')::date, pg_temp.get('mon')::date + 7) returning id into sid;
  r := public.sms_class_generate(sid, null);
  perform pg_temp.ok((r->>'created')::int = 0 and jsonb_array_length(r->'skipped') = 2
                     and r->'skipped'->0->>'reason' = 'overlap' and r->'skipped'->0->>'with' = 'Ana Semanal', 'choque con otra clase: se salta y dice con quién');
  insert into public.sms_class_schedules (student_id, weekday, start_time, minutes, valid_from, valid_until)
  values (pg_temp.get('beto')::uuid, 3, '08:00', 45, pg_temp.get('mon')::date, pg_temp.get('mon')::date + 9) returning id into sid;
  r := public.sms_class_generate(sid, null);
  perform pg_temp.ok((r->>'created')::int = 1 and r->'skipped'->0->>'reason' = 'blocked', 'día bloqueado (festivo): se salta');
  perform pg_temp.put('sch_beto', sid::text);
end $$;

-- Mover una sesión del horario no hace que el generador la vuelva a crear.
do $$ declare b uuid; r jsonb; begin
  select id into b from public.sms_bookings where schedule_id = pg_temp.get('sch')::uuid order by starts_at limit 1;
  update public.sms_bookings set starts_at = starts_at + interval '1 day', ends_at = ends_at + interval '1 day' where id = b;
  r := public.sms_class_generate(pg_temp.get('sch')::uuid, pg_temp.get('mon')::date + 60);
  perform pg_temp.ok((r->>'created')::int = 0, 'una clase movida no se duplica');
  perform pg_temp.ok((select count(*) from public.sms_outbox where booking_id = b and kind = 'booking_rescheduled') = 1,
                     'mover una clase sí prepara el aviso de reprogramación');
  perform pg_temp.put('moved', b::text);
end $$;

-- Notas de la clase y puntos logrados.
reset role;
insert into public.sms_step_items (step_no, text, sort) values (1, 'Usa I/you/he/she/it sin dudar', 1), (1, 'Distingue he y she al hablar', 2);
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}', false);
do $$ declare it uuid; failed boolean := false; begin
  insert into public.sms_class_notes (booking_id, student_id, step_no, covered, homework)
  values (pg_temp.get('moved')::uuid, pg_temp.get('ana')::uuid, 1, 'Pronombres sujeto', '10 frases');
  perform pg_temp.ok((select covered from public.sms_class_notes where booking_id = pg_temp.get('moved')::uuid) = 'Pronombres sujeto', 'el equipo guarda notas de la clase');
  select id into it from public.sms_step_items order by sort limit 1;
  insert into public.sms_item_progress (student_id, item_id) values (pg_temp.get('ana')::uuid, it);
  delete from public.sms_item_progress where student_id = pg_temp.get('ana')::uuid and item_id = it;
  perform pg_temp.ok(not exists (select 1 from public.sms_item_progress where student_id = pg_temp.get('ana')::uuid), 'el equipo marca y desmarca puntos');
  insert into public.sms_item_progress (student_id, item_id) values (pg_temp.get('ana')::uuid, it);
  begin insert into public.sms_step_items (step_no, text) values (2, 'No debería'); exception when others then failed := true; end;
  perform pg_temp.ok(failed, 'solo un administrador cambia los puntos de la ruta');
  update public.sms_students set route_entry_step = 5, route_overrides = '{"3":"in"}' where id = pg_temp.get('ana')::uuid;
  perform pg_temp.ok((select route_entry_step from public.sms_students_v where id = pg_temp.get('ana')::uuid) = 5, 'punto de entrada visible en la vista');
  failed := false;
  begin update public.sms_students set route_overrides = '[1,2]' where id = pg_temp.get('ana')::uuid; exception when check_violation then failed := true; end;
  perform pg_temp.ok(failed, 'route_overrides debe ser un objeto');
end $$;

-- Detener un horario: cancela las futuras sin avisos uno por uno.
do $$ declare r jsonb; n_out int; begin
  n_out := (select count(*) from public.sms_outbox);
  r := public.sms_class_stop(pg_temp.get('sch')::uuid, pg_temp.get('mon')::date + 7);
  perform pg_temp.ok((r->>'cancelled')::int = 3, 'detener desde la 2.ª semana cancela 3 sesiones');
  perform pg_temp.ok((select count(*) from public.sms_outbox) = n_out, 'detener no llena Mensajes');
  perform pg_temp.ok((select not active and valid_until = pg_temp.get('mon')::date + 6 from public.sms_class_schedules where id = pg_temp.get('sch')::uuid), 'el horario queda inactivo hasta el día anterior');
  r := public.sms_class_generate(pg_temp.get('sch')::uuid, pg_temp.get('mon')::date + 60);
  perform pg_temp.ok((r->>'created')::int = 0, 'un horario detenido no genera más');
  perform pg_temp.ok(public.sms_class_extend() >= 0, 'extender corre sin errores');
end $$;

-- Ajustes: presets del punto de entrada (solo admin y validados).
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', false);
do $$ declare failed boolean := false; begin
  perform public.sms_update_settings('{"route_entry_presets":[{"label":"A1 · desde cero","step":1},{"label":"B1−","step":9}]}');
  perform pg_temp.ok(jsonb_array_length(public.sms_settings_get()->'route_entry_presets') = 2, 'presets del punto de entrada guardados');
  begin perform public.sms_update_settings('{"route_entry_presets":[{"label":"x","step":150}]}'); exception when others then failed := true; end;
  perform pg_temp.ok(failed, 'presets inválidos se rechazan');
  -- Fusión: horarios, notas y puntos pasan a la ficha que queda.
  insert into public.sms_class_schedules (student_id, weekday, start_time, valid_from) values (pg_temp.get('dup')::uuid, 5, '07:00', current_date);
  insert into public.sms_item_progress (student_id, item_id) select pg_temp.get('dup')::uuid, id from public.sms_step_items;
  perform public.sms_merge_students(pg_temp.get('ana')::uuid, pg_temp.get('dup')::uuid);
  perform pg_temp.ok((select count(*) from public.sms_class_schedules where student_id = pg_temp.get('ana')::uuid) = 2, 'fusión mueve los horarios');
  perform pg_temp.ok((select count(*) from public.sms_item_progress where student_id = pg_temp.get('ana')::uuid) = 2, 'fusión une los puntos sin duplicar');
  perform pg_temp.ok(jsonb_array_length(public.sms_student_export(pg_temp.get('ana')::uuid)->'class_notes') = 1, 'la exportación incluye las notas de clase');
  perform pg_temp.ok((public.sms_backup_export() ? 'class_schedules'), 'el respaldo incluye los horarios');
  perform public.sms_anonymize_student(pg_temp.get('ana')::uuid);
  perform pg_temp.ok((select covered is null from public.sms_class_notes where student_id = pg_temp.get('ana')::uuid), 'borrar datos personales borra el texto de las notas');
  perform pg_temp.ok(not exists (select 1 from public.sms_class_schedules where student_id = pg_temp.get('ana')::uuid and active), 'y detiene sus horarios');
end $$;
reset role;

\echo V15_TESTS_PASSED
