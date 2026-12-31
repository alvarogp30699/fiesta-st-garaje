// Fiesta ST Garaje — servidor (Cloudflare Worker)
// Configuración en wrangler.jsonc (base de datos DB, variable SOURCE, cron cada minuto).
// Secret APP_KEY: contraseña de la app.
// SOURCE = "mock" (coche simulado) o "ford" (coche real).

const SCHEMA = '3';
let TANK_L = 45;                 // depósito (Fiesta ST Mk8: 45 L); se cambia en Ajustes → Tu coche
const LIVE_MIN_INTERVAL_S = 30;  // con Ford real: no consultar más a menudo
const GAP_PARKED_S = 300;        // registro del histórico aparcado
const GAP_DRIVING_S = 60;        // registro del histórico en marcha
const POINT_GAP_S = 15;          // puntos del recorrido
const UNLOCKED_GRACE_S = 480;    // margen antes de avisar de coche abierto (da tiempo a las comprobaciones tras aparcar)
const PARK_CHECKS_S = [180, 360, 900, 1800]; // tras apagar, se le pide el estado al coche a los 3, 6, 15 y 30 min para ver si lo has cerrado
// (algunos modelos, como el Focus, no mandan el cierre hasta que se les despierta otra vez)
const TYRE_MIN = 2.2, BATT_MIN = 12.2, FUEL_MIN = 12, OIL_WARM = 80;
// El Ministerio está cambiando de servidor (diciembre 2026): se prueba primero el nuevo y, si no, el de siempre
const FUEL_APIS = [
  'https://energia.serviciosmin.gob.es/ServiciosRestCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProvincia/',
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/FiltroProvincia/'
];
// "dd/mm/aaaa hh:mm:ss" del Ministerio → ms
function minDate(s) { const m = String(s || '').match(/(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2})/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4] - 1, +m[5]) : null; }
const FUEL_FIELDS = { '95': 'Precio Gasolina 95 E5', '98': 'Precio Gasolina 98 E5' };
const PUSH_SUBJECT = 'https://alvarogp30699.github.io/fiesta-st-garaje/';
// Circuitos conocidos: centro del recinto y radio en km (o rectángulo "box" para la Nordschleife).
// approx: ubicación sacada de la dirección, no de coordenadas publicadas.
const CIRCUITS = [
  { id: 'albacete', name: 'Circuito de Albacete', lat: 39.00782, lon: -1.79590, r: 1.0 },
  { id: 'motorland', name: 'MotorLand Aragón', lat: 41.0755, lon: -0.1980, r: 1.9 },
  { id: 'jarama', name: 'Circuito del Jarama', lat: 40.61711, lon: -3.58558, r: 0.9 },
  { id: 'montmelo', name: 'Circuit de Barcelona-Catalunya', lat: 41.5700, lon: 2.2611, r: 1.5 },
  { id: 'cheste', name: 'Circuit Ricardo Tormo (Cheste)', lat: 39.48583, lon: -0.62806, r: 1.2 },
  { id: 'navarra', name: 'Circuito de Navarra', lat: 42.56106, lon: -2.16361, r: 1.3 },
  { id: 'jerez', name: 'Circuito de Jerez', lat: 36.70833, lon: -6.03417, r: 1.3 },
  { id: 'almeria', name: 'Circuito de Almería', lat: 37.0899, lon: -2.2719, r: 2.0 },
  { id: 'guadix', name: 'Circuito de Guadix', lat: 37.40167, lon: -3.07472, r: 1.2 },
  { id: 'monteblanco', name: 'Circuito Monteblanco', lat: 37.35917, lon: -6.56565, r: 1.5 },
  { id: 'calafat', name: 'Circuit de Calafat', lat: 40.93389, lon: 0.84167, r: 1.0 },
  { id: 'cartagena', name: 'Circuito de Cartagena', lat: 37.64556, lon: -1.03626, r: 1.0 },
  { id: 'parcmotor', name: 'Parcmotor Castellolí', lat: 41.5902, lon: 1.69077, r: 1.3 },
  { id: 'ascari', name: 'Ascari Race Resort', lat: 36.82556, lon: -5.08361, r: 1.5 },
  { id: 'alcarras', name: "Circuit d'Alcarràs", lat: 41.575, lon: 0.500, r: 3.5, approx: true },
  { id: 'kotarr', name: 'Circuito Kotarr', lat: 41.800, lon: -3.570, r: 3.0, approx: true },
  { id: 'mallorca', name: 'Circuit Mallorca (Llucmajor)', lat: 39.505, lon: 2.850, r: 3.5, approx: true },
  // Nürburgring: GP-Strecke por radio y Nordschleife por rectángulo (el lazo de 20,8 km)
  { id: 'nring-gp', group: 'nring', name: 'Nürburgring GP-Strecke', lat: 50.3330, lon: 6.9440, r: 1.1 },
  { id: 'nring-nords', group: 'nring', name: 'Nürburgring Nordschleife', box: [50.336, 6.905, 50.388, 7.022] }
];
let CUSTOM_CIRCUITS = []; // añadidos desde la app ("Guardar este circuito"), se cargan en prepare()
function inCircuit(c, loc) {
  if (c.box) return loc.lat >= c.box[0] && loc.lat <= c.box[2] && loc.lon >= c.box[1] && loc.lon <= c.box[3];
  return distKm(loc.lat, loc.lon, c.lat, c.lon) <= c.r;
}
function circuitAt(loc) {
  if (!loc || loc.lat == null) return null;
  return [...CUSTOM_CIRCUITS, ...CIRCUITS].find(c => inCircuit(c, loc)) || null;
}
// Nombre final de una sesión según las zonas recorridas (variantes del Nürburgring)
function sessionName(zones, fallback) {
  const z = new Set(zones || []);
  if (z.has('nring-gp') && z.has('nring-nords')) return 'Nürburgring 24h (GP + Nordschleife)';
  if (z.has('nring-nords')) return 'Nürburgring Nordschleife';
  if (z.has('nring-gp')) return 'Nürburgring GP-Strecke';
  return fallback;
}
const CIRCUIT_MIN_SHARE = 0.5; // para etiquetar un trayecto como circuito, al menos la mitad de los puntos dentro
const TYRE_NAMES = { fl: 'delantera izquierda', fr: 'delantera derecha', rl: 'trasera izquierda', rr: 'trasera derecha' };
const DEFAULT_MAINT = [
  ['Aceite y filtro', 15000, 12],
  ['Revisión oficial Ford', 20000, 12],
  ['Revisar pastillas delanteras', 10000, null],
  ['Filtro de aire', 30000, 24],
  ['Líquido de frenos', null, 24]
];

const APP = {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
    if (!env.APP_KEY) return json({ error: 'Falta el secret APP_KEY en el Worker' }, 500);
    // Siri (app Atajos): la contraseña puede ir en la dirección y siempre contesta con una frase, aunque falle
    if (new URL(req.url).pathname === '/api/siri') {
      const u = new URL(req.url);
      const say = (t, st = 200) => new Response(t, { status: st, headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' } });
      if ((req.headers.get('x-app-key') || u.searchParams.get('k')) !== env.APP_KEY) return say('La contraseña del atajo no es correcta. Vuelve a copiar la dirección desde los ajustes de la app.');
      try { await prepare(env); return say(await siriText(env)); }
      catch (e) { console.error('siri', e); return say('Ahora mismo no puedo leer el coche: ' + String(e.message || e)); }
    }
    if (req.headers.get('x-app-key') !== env.APP_KEY) return json({ error: 'Contraseña incorrecta' }, 401);
    const url = new URL(req.url);
    const p = url.pathname, m = req.method;
    let mt;
    try {
      await prepare(env);
      // Varias consultas en una sola petición (la app la usa al abrirse: con poca cobertura carga mucho antes)
      if (m === 'GET' && p === '/api/bundle') {
        const paths = (url.searchParams.get('p') || '').split(',').filter(q => q.startsWith('/api/') && !q.startsWith('/api/bundle')).slice(0, 25);
        const out = {};
        await Promise.all(paths.map(async q => {
          try { const r = await APP.fetch(new Request(new URL(q, req.url), { headers: req.headers }), env, ctx); out[q] = { s: r.status, j: await r.json() }; }
          catch (e) { out[q] = { s: 500, j: { error: String(e.message || e) } }; }
        }));
        return json(out);
      }
      if (m === 'GET' && p === '/api/live') return json(await getLive(env, ctx));
      if (m === 'GET' && p === '/api/history') return json(await getHistory(env, clampInt(url.searchParams.get('days'), 1, 365, 7)));
      if (m === 'GET' && p === '/api/battery') return json(await getBattery(env, clampInt(url.searchParams.get('days'), 3, 90, 14)));
      if (m === 'GET' && p === '/api/refuels') return json(await getRefuels(env));
      if (m === 'GET' && p === '/api/fuel-discounts') return json({ list: await fuelDiscounts(env) });
      if (m === 'POST' && p === '/api/fuel-discounts') return json({ list: await saveFuelDiscounts(env, await req.json()) });
      if (m === 'POST' && (mt = p.match(/^\/api\/refuels\/(\d+)$/))) return json(await updateRefuel(env, +mt[1], await req.json()));
      if (m === 'POST' && p === '/api/pump/read') return json(await readPump(env, await req.json()));
      if (m === 'POST' && p === '/api/pump/save') return json(await savePump(env, await req.json()));
      if (m === 'GET' && (mt = p.match(/^\/api\/refuels\/(\d+)\/photo$/))) return pumpPhoto(env, +mt[1]);
      if (m === 'POST' && p === '/api/ford/connect') return json(await fordConnect(env, await req.json()));
      if (m === 'POST' && p === '/api/ford/refresh') return json(await fordRefresh(env));
      if (m === 'GET' && p === '/api/ford/status') return json(await fordStatus(env));
      if (m === 'GET' && p === '/api/circuits') return json(await circuitStats(env));
      if (m === 'POST' && p === '/api/circuits/custom') return json(await addCustomCircuit(env, await req.json()));
      if (m === 'DELETE' && p.startsWith('/api/circuits/custom/')) return json(await delCustomCircuit(env, decodeURIComponent(p.slice(21))));
      if (m === 'GET' && p === '/api/track') return json(await getTrack(env));
      if (m === 'POST' && p === '/api/track') return json(await setTrack(env, await req.json()));
      if (m === 'GET' && p === '/api/tyreset') return json(await getTyreSet(env));
      if (m === 'POST' && p === '/api/tyreset') return json(await setTyreSet(env, await req.json()));
      if (m === 'GET' && p === '/api/trackdays') return json(await trackDays(env));
      if (m === 'POST' && p === '/api/trackdays/note') return json(await setTrackNote(env, await req.json()));
      if (m === 'GET' && p === '/api/deadlines') return json(await listDeadlines(env));
      if (m === 'POST' && p === '/api/deadlines') return json(await saveDeadline(env, await req.json()));
      if (m === 'DELETE' && p.startsWith('/api/deadlines/')) return json(await deleteDeadline(env, decodeURIComponent(p.slice(15))));
      if (m === 'GET' && p === '/api/widget') return json(await widget(env));
      if (m === 'GET' && p === '/api/fuel/advice') return json(await refuelAdvice(env));
      if (m === 'GET' && p === '/api/engine') return json(await engineStats(env, clampInt(url.searchParams.get('days'), 7, 365, 30)));
      if (m === 'GET' && p === '/api/trackprep') return json(await trackPrep(env));
      if (m === 'GET' && p === '/api/car-config') return json(await carConfig(env));
      if (m === 'POST' && p === '/api/car-config') return json(await setCarConfig(env, await req.json()));
      if (m === 'GET' && p === '/api/month') return json(await monthSummary(env, url.searchParams.get('m')));
      if (m === 'GET' && p === '/api/year') return json(await yearSummary(env, url.searchParams.get('y')));
      if (m === 'GET' && /^\/api\/trips\/\d+\/coach$/.test(p)) return json(await coachTrip(env, Number(p.split('/')[3]), url.searchParams.get('regen') === '1'));
      if (m === 'GET' && p === '/api/coach') return json(await coachTrend(env));
      if (m === 'POST' && p === '/api/maintenance/invoice') return json(await readInvoice(env, await req.json()));
      if (m === 'POST' && p === '/api/maintenance/done') return json(await maintDone(env, await req.json()));
      if (m === 'POST' && p === '/api/explain') return json(await explainAlert(env, await req.json()));
      if (m === 'POST' && p === '/api/transcribe') return json(await transcribe(env, await req.json()));
      if (m === 'GET' && p === '/api/drive-now') return json(await driveNow(env));
      if (m === 'GET' && p === '/api/forecast') return json(await forecast(env));
      if (m === 'GET' && p === '/api/selfcheck') return json((await kvJson(env, 'selfcheck')) || { runs: [] });
      if (m === 'POST' && p === '/api/selfcheck') return json(await selfCheck(env, true));
      if (m === 'GET' && p === '/api/backups') return json(await listBackups(env));
      if (m === 'GET' && p.startsWith('/api/backups/')) return json(await getBackup(env, decodeURIComponent(p.slice(13))));
      if (m === 'GET' && p === '/api/expenses') return json(await listExpenses(env, url.searchParams.get('year')));
      if (m === 'POST' && p === '/api/expenses') return json(await saveExpense(env, await req.json()));
      if (m === 'GET' && p === '/api/places') return json({ places: await getPlaces(env) });
      if (m === 'GET' && p === '/api/places/suggest') return json(await placeSuggest(env));
      if (m === 'POST' && p === '/api/places/suggest') return json(await placeDismiss(env, await req.json()));
      if (m === 'GET' && p === '/api/home-trip') return json(await homeTrip(env));
      if (m === 'GET' && p === '/api/fuel-model') return json(await kvJson(env, 'fuel_model') || {});
      if (m === 'POST' && p === '/api/places') return json(await savePlace(env, await req.json()));
      if (m === 'GET' && p === '/api/tyres') return json(await getTyrePrefs(env));
      if (m === 'POST' && p === '/api/tyres') return json(await setTyrePrefs(env, await req.json()));
      if (m === 'GET' && p === '/api/guard') return json(await getGuard(env));
      if (m === 'POST' && p === '/api/guard') return json(await setGuard(env, await req.json()));
      if (m === 'GET' && p === '/api/parking') return json(await getParking(env));
      if (m === 'POST' && p === '/api/parking') return json(await setParking(env, await req.json()));
      if (m === 'GET' && p === '/api/export') return json(await exportAll(env));
      if (m === 'GET' && p === '/api/trips/records') return json(await tripRecords(env));
      if (m === 'GET' && p === '/api/fuel') return json(await nearbyFuel(env, url.searchParams));
      if (m === 'POST' && p === '/api/fuel/fav') return json(await setFavStation(env, await req.json()));
      if (m === 'GET' && p === '/api/fuel/fav/prices') return json(await favPrices(env));
      if (m === 'POST' && p === '/api/fuel/fav/alert') return json(await setFavAlert(env, await req.json()));
      if (m === 'POST' && p === '/api/ask') return json(await askCar(env, await req.json()));
      if (m === 'POST' && p === '/api/lock') return json(await fordLock(env, true));
      if (m === 'POST' && p === '/api/expenses/read') return json(await readTicket(env, await req.json()));
      if (m === 'GET' && p === '/api/notif-prefs') return json(await notifPrefs(env));
      if (m === 'POST' && p === '/api/notif-prefs') return json(await setNotifPrefs(env, await req.json()));
      if (m === 'POST' && p === '/api/unlock') { await checkPin(env, (await req.json().catch(() => ({}))).pin); return json(await fordLock(env, false)); }
      if (m === 'POST' && p === '/api/unlock-pin') return json(await setPin(env, await req.json()));
      if (m === 'GET' && p === '/api/debug/comms') {
        // Lo más reciente que haya: la última respuesta de Ford guardada o el último dato con esta información
        let d = {};
        const fr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_raw'").first();
        if (fr) { try { const mt = mapTelemetry(JSON.parse(fr.v)); d = { conn: mt.conn, cmd_states: mt.cmd_states }; } catch (e) {} }
        if (!d.cmd_states || !d.cmd_states.length) { const row = await env.DB.prepare("SELECT ts, data FROM snapshots WHERE data LIKE '%cmd_states%' ORDER BY ts DESC LIMIT 1").first(); if (row) d = JSON.parse(row.data); }
        const lg = await env.DB.prepare("SELECT v FROM kv WHERE k = 'refresh_log'").first();
        return json({ conn: d.conn || null, states: d.cmd_states || [], requests: lg ? JSON.parse(lg.v) : [] });
      }
      if (m === 'POST' && p === '/api/car-color/detect') { // vuelve a modo automático y lo pide a Ford
        const cur = await carConfig(env);
        await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('car_cfg', ?)").bind(JSON.stringify({ ...cur, color_src: '' })).run();
        const pnt = await fordPaint(env);
        return json({ paint: pnt, car: await carConfig(env) });
      }
      if (m === 'GET' && p === '/api/debug/metrics') {
        // Qué datos manda este coche a Ford (nombres, última hora y un valor de ejemplo; sin la posición)
        const raw = await kvJson(env, 'ford_raw');
        const mm = (raw && raw.metrics) || {};
        const list = Object.entries(mm).filter(([k]) => k !== 'position').map(([k, v]) => {
          const x = Array.isArray(v) ? v[0] : v;
          const val = x && x.value !== undefined ? x.value : x;
          // Los testigos se enseñan resumidos: cuáles hay y cuáles están encendidos
          if (k === 'indicators' && v && typeof v === 'object') {
            const ks = Object.keys(v), on = ks.filter(n => { const y = v[n]; return y && (y.value === true || /^(ON|TRUE|ACTIVE)$/i.test(String(y.value))); });
            return { name: k, at: null, value: `${ks.length} testigos · encendidos: ${on.length ? on.join(', ') : 'ninguno'} · lista: ${ks.join(', ')}` };
          }
          const full = ['customMetrics', 'tirePressure', 'configurations'].includes(k);
          return { name: k, at: x && x.updateTime || null, value: typeof val === 'object' ? JSON.stringify(full ? v : val).slice(0, full ? 3000 : 80) : String(val).slice(0, 80) };
        }).sort((a, b) => a.name.localeCompare(b.name));
        return json({ count: list.length, list, model: CAR_MODEL || null });
      }
      if (m === 'GET' && p === '/api/debug/locks') {
        const row = await env.DB.prepare("SELECT ts, data FROM snapshots WHERE data LIKE '%raw_locks%' ORDER BY ts DESC LIMIT 1").first();
        const d = row ? JSON.parse(row.data) : {};
        const lg = await env.DB.prepare("SELECT v FROM kv WHERE k = 'refresh_log'").first();
        return json({ ts: row ? row.ts : null, locked: d.locked ?? null, doors_open: d.doors_open || [], windows_open: d.windows_open || [],
          lock_ts: d.lock_ts || null, refreshes: lg ? JSON.parse(lg.v) : [], raw: d.raw_locks || null });
      }
      if (m === 'GET' && p === '/api/anomalies') return json({ items: await anomalies(env, true) });
      if (m === 'GET' && p === '/api/outings') return json(await outings(env));
      if (m === 'GET' && (mt = p.match(/^\/api\/outings\/(\d+)$/))) return json(await outings(env, +mt[1]));
      if (m === 'GET' && p === '/api/trips') return json(await listTrips(env, clampInt(url.searchParams.get('limit'), 1, 200, 40)));
      if (m === 'GET' && (mt = p.match(/^\/api\/trips\/(\d+)$/))) return json(await getTrip(env, +mt[1]));
      if (m === 'GET' && p === '/api/maintenance') return json(await listMaint(env));
      if (m === 'POST' && p === '/api/maintenance') return json(await saveMaint(env, await req.json()));
      if (m === 'POST' && (mt = p.match(/^\/api\/maintenance\/(\d+)\/done$/))) return json(await doneMaint(env, +mt[1]));
      if (m === 'DELETE' && (mt = p.match(/^\/api\/maintenance\/(\d+)$/))) return json(await deleteMaint(env, +mt[1]));
      if (m === 'GET' && p === '/api/push/key') return json({ key: (await vapidKeys(env)).pub });
      if (m === 'POST' && p === '/api/push/subscribe') return json(await subscribe(env, await req.json()));
      if (m === 'POST' && p === '/api/push/test') {
        return json(await sendPushAll(env, { title: CAR_LABEL, body: 'Los avisos funcionan correctamente.', url: '#estado', tag: 'test' }));
      }
      return json({ error: 'Ruta no encontrada' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, e.status || 500);
    }
  },

  async scheduled(event, env, ctx) {
    await prepare(env);
    const st = await loadState(env);
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    // Con Ford real: aparcado, una consulta cada 2 min (para pillar pronto el arranque); en marcha, cada minuto.
    const poll = src(env) !== 'ford' || st.trip || minute % 2 === 0 || (st.pollUntil && Date.now() < st.pollUntil) || (st.parkChecks && st.parkChecks.length);
    if (poll) {
      try { await ingest(env, await readCar(env), st); await fordHealth(env, null); }
      catch (e) { console.error('ingest', e); await fordHealth(env, e); }
    }
    // Tras aparcar: comprobar si se ha cerrado (el coche no avisa solo de que lo has cerrado)
    const stp = await loadState(env);
    if (src(env) === 'ford' && stp.parkChecks && stp.parkChecks.length && Date.now() >= stp.parkChecks[0]) {
      stp.parkChecks.shift();
      if (!stp.parkChecks.length) stp.parkChecks = null;
      stp.pollUntil = Date.now() + 240e3; // preguntar cada minuto un rato para ver la respuesta
      await stateStmt(env.DB, stp).run();
      try { await fordRefresh(env, { auto: true, every: 1, wake: true, why: 'comprobar cierre' }); } catch (e) { console.error('parkcheck', e); }
    }
    // En marcha el coche casi no manda nada por su cuenta: se le pide el estado cada 2 min, hasta 8 h por trayecto
    // (con el motor en marcha no gasta batería, y así el mapa de los viajes largos sale bien).
    const st2 = await loadState(env);
    const age = st2.trip ? Date.now() - st2.trip.start_ts : 0;
    if (src(env) === 'ford' && st2.trip && age < 8 * 3600e3) {
      try { await fordRefresh(env, { auto: true, every: 115e3 }); } catch (e) { console.error('autorefresh', e); }
    }
    await parkingTimer(env);
    await daily(env, event.scheduledTime);
    try { await weeklyPush(env, event.scheduledTime); } catch (e) { console.error('semanal', e); }
    try { await outingPush(env); } catch (e) { console.error('escapada', e); }
    try { await homeTripPush(env); } catch (e) { console.error('vuelta a casa', e); }
    try { await selfCheckNightly(env, event.scheduledTime); } catch (e) { console.error('revisión automática', e); }
    try { if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'radii_v1'").first())) { await learnPlaceRadii(env); await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('radii_v1', '1')").run(); } } catch (e) { console.error('radios', e); }
    try { await flushQuietQueue(env); } catch (e) { console.error('cola avisos', e); }
    try { // color del coche: se pregunta a Ford si aún no se sabe (como mucho cada 6 h)
      if (src(env) === 'ford') {
        const pr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'paint'").first(), p0 = pr ? JSON.parse(pr.v) : null;
        if (!p0 || (!p0.hex && Date.now() - p0.at > 6 * 3600e3)) await fordPaint(env);
      }
    } catch (e) { console.error('color', e); await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('paint', ?)").bind(JSON.stringify({ at: Date.now(), hex: null, error: String(e.message || e).slice(0, 200) })).run(); }
    try { await coldPressureAlert(env, event.scheduledTime); } catch (e) { console.error('presiones frío', e); }
    try { await geoBackfill(env); } catch (e) { console.error('geo', e); }
    try { await elevBackfill(env); } catch (e) { console.error('elev', e); }
    try { // al cerrar cada trayecto (y con su desnivel ya calculado), se reparte de nuevo el depósito en curso
      const lt = await env.DB.prepare("SELECT MAX(id) id FROM trips WHERE elev IS NOT NULL OR end_ts < ?").bind(Date.now() - 900e3).first();
      const sm = await env.DB.prepare("SELECT v FROM kv WHERE k = 'smooth_last'").first();
      if (lt && lt.id && (!sm || Number(sm.v) !== lt.id)) {
        await smoothOpenTank(env);
        await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('smooth_last', ?)").bind(String(lt.id)).run();
        if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'recon_v2'").first())) { // depósitos cerrados con el reparto nuevo
          const { results } = await env.DB.prepare('SELECT ts FROM refuels WHERE fuel_after >= 97 ORDER BY ts').all();
          for (const x of results) await reconcileTank(env, x.ts);
          await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('recon_v2', '1')").run();
        }
      }
    } catch (e) { console.error('reparto', e); }
    try { // cada depósito lleno nuevo: aprender el consumo y volver a repartir todos los depósitos cerrados y el actual
      const n = (await env.DB.prepare('SELECT COUNT(*) c FROM refuels WHERE fuel_after >= 97').first()).c;
      const fmn = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fm_n'").first();
      if (!fmn || Number(fmn.v) !== n) {
        await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fm_n', ?)").bind(String(n)).run();
        await learnFuelModel(env);
        const { results } = await env.DB.prepare('SELECT ts FROM refuels WHERE fuel_after >= 97 ORDER BY ts').all();
        for (const x of results) await reconcileTank(env, x.ts);
        await smoothOpenTank(env);
      }
    } catch (e) { console.error('modelo consumo', e); }
    try { // una sola vez: repartir los litros reales en los depósitos ya cerrados
      if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'recon_v1'").first())) {
        const { results } = await env.DB.prepare('SELECT ts FROM refuels WHERE fuel_after >= 97 ORDER BY ts').all();
        for (const x of results) await reconcileTank(env, x.ts);
        await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('recon_v1', '1')").run();
      }
    } catch (e) { console.error('recon', e); }
    try { await pathBackfill(env); } catch (e) { console.error('ruta', e); }
    try { await priceHistBackfill(env); } catch (e) { console.error('histórico precios', e); }
    try { await weeklyBackup(env, event.scheduledTime); } catch (e) { console.error('copia', e); }
  }
};
export default APP;

// ---------- Fuente de datos ----------

async function readCar(env) {
  const car = src(env) === 'ford' ? await fordCar(env) : mockCar(Date.now());
  applyTyrePrefs(car, await getTyrePrefs(env));
  const track = await getTrack(env);
  const here = circuitAt(car.location);
  car.circuit = here ? here.name : null;
  if (here) { track.active = true; track.auto = true; track.circuit = here.name; }
  car.track = track.active ? track : null;
  // Recién aparcado y aún sin dato de cierre: se está comprobando (no asustar con "Abierto")
  const stRow = await env.DB.prepare("SELECT v FROM kv WHERE k = 'state'").first();
  const stNow = stRow ? JSON.parse(stRow.v) : {};
  const notShut = car.locked === false || (car.doors_open || []).length || (car.windows_open || []).length;
  car.lock_checking = !!notShut && car.ignition === 'off' && (!!(stNow.parkChecks && stNow.parkChecks.length) ||
    !!(stNow.parked && Date.now() - stNow.parked.ts < UNLOCKED_GRACE_S * 1000));
  // Viaje en curso (para la pantalla de conducción)
  if (stNow.trip && car.ignition !== 'off') {
    const t = stNow.trip, km = car.odometer_km != null && t.start_odo != null ? Math.max(0, car.odometer_km - t.start_odo) : null;
    const ffRow = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
    const fuelL = t.start_fuel != null && car.fuel_pct != null ? Math.max(0, (t.start_fuel - car.fuel_pct) / 100 * TANK_L * (ffRow ? Number(ffRow.v) : 1)) : null;
    const mins = (Date.now() - t.start_ts) / 60e3;
    car.trip_live = { start_ts: t.start_ts, km, mins: Math.round(mins), avg: km && mins > 1 ? Math.round(km / (mins / 60)) : null,
      fuel_l: fuelL != null ? round(fuelL, 1) : null, l100: km > 15 && fuelL ? round(fuelL / km * 100, 1) : null, warm: !!t.warm, max_speed: t.max_speed || null };
  }
  car.alerts = Object.entries(carAlerts(car)).filter(([k]) => !(track.active && k.startsWith('tyre_')) && !(car.lock_checking && (k === 'unlocked' || k === 'open'))).map(([, v]) => v);
  return car;
}

// ---------- Ford real (mismas llamadas que la app oficial; ver pyfordpass) ----------

const FORD = {
  UA: 'okhttp/4.12.0', APP_ID: '667D773E-1BDC-4139-8AD0-2B16474E8DC7', COUNTRY: 'ESP', LOCALE: 'es-ES',
  FOUND: 'https://api.foundational.ford.com', TMC_ACC: 'https://accounts.autonomic.ai', TMC: 'https://api.autonomic.ai'
};

function jwtExp(t) {
  try {
    let p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    while (p.length % 4) p += '=';
    return (JSON.parse(atob(p)).exp || 0) * 1000;
  } catch (e) { return 0; }
}

async function fordLoad(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford'").first();
  return row ? JSON.parse(row.v) : null;
}
async function fordSave(env, f) {
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('ford', ?)").bind(JSON.stringify(f)).run();
}

async function fordTokens(env) {
  const f = await fordLoad(env);
  if (!f || !f.cat_refresh) throw httpError('El coche no está conectado con Ford.', 409);
  const now = Date.now();
  let changed = false;
  if (!f.cat || !f.cat_exp || f.cat_exp - now < 120e3) {
    const r = await fetch(FORD.FOUND + '/api/token/v2/cat-with-refresh-token', {
      method: 'POST',
      headers: { 'application-id': FORD.APP_ID, 'content-type': 'application/json', 'user-agent': FORD.UA },
      body: JSON.stringify({ refresh_token: f.cat_refresh })
    });
    if (!r.ok) {
      f.error = `Renovar acceso: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
      await fordSave(env, f);
      throw httpError('Ford ha rechazado el acceso guardado. Hay que volver a conectar la cuenta.', 502);
    }
    const j = await r.json();
    f.cat = j.access_token;
    if (j.refresh_token) f.cat_refresh = j.refresh_token;
    f.cat_exp = jwtExp(f.cat) || now + (j.expires_in || 1800) * 1000;
    f.tmc = null;
    changed = true;
  }
  if (!f.tmc || !f.tmc_exp || f.tmc_exp - now < 120e3) {
    const r = await fetch(FORD.TMC_ACC + '/v1/auth/oidc/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': FORD.UA },
      body: new URLSearchParams({
        client_id: 'fordpass-prod', grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_issuer: 'fordpass', subject_token: f.cat_refresh, subject_token_type: 'urn:ietf:params:oauth:token-type:jwt'
      })
    });
    if (!r.ok) {
      f.error = `Token de telemetría: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`;
      await fordSave(env, f);
      throw httpError('Ford no ha dado acceso a la telemetría del coche.', 502);
    }
    const j = await r.json();
    f.tmc = j.access_token;
    f.tmc_exp = jwtExp(f.tmc) || now + (j.expires_in || 1800) * 1000;
    changed = true;
  }
  if (changed) { f.error = null; await fordSave(env, f); }
  return f;
}

async function fordCar(env) {
  const f = await fordTokens(env);
  const r = await fetch(`${FORD.TMC}/v1beta/telemetry/sources/fordpass/vehicles/${f.vin}:query`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tmc, 'content-type': 'application/json', 'user-agent': FORD.UA },
    body: '{}'
  });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    f.error = `Telemetría: HTTP ${r.status} ${t}`;
    if (r.status === 401) f.tmc = null;
    await fordSave(env, f);
    throw httpError(`Ford no ha devuelto datos del coche (HTTP ${r.status}).`, 502);
  }
  const data = await r.json();
  // Guardamos la última respuesta en bruto (como mucho una vez por hora) para ajustar la traducción.
  const raw = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_raw_at'").first();
  if (!raw || Date.now() - Number(raw.v) > 3600e3) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('ford_raw', ?)").bind(JSON.stringify(data).slice(0, 900000)),
      env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('ford_raw_at', ?)").bind(String(Date.now()))
    ]);
  }
  return mapTelemetry(data);
}

const DOORS_ES = {
  DRIVER: 'puerta conductor', PASSENGER: 'puerta acompañante', UNSPECIFIED_FRONT: 'puerta delantera',
  REAR_LEFT: 'puerta trasera izq.', REAR_RIGHT: 'puerta trasera der.', TAILGATE: 'maletero', INNER_TAILGATE: 'maletero',
  HOOD: 'capó', HOOD_DOOR: 'capó', ROOF: 'techo'
};
const GEARS = { PARK: 'P', REVERSE: 'R', NEUTRAL: 'N', DRIVE: 'D', FIRST: 1, SECOND: 2, THIRD: 3, FOURTH: 4, FIFTH: 5, SIXTH: 6, SEVENTH: 7 };

function mapTelemetry(data) {
  const m = data.metrics || {};
  const val = k => { const e = m[k]; return e && !Array.isArray(e) && typeof e === 'object' ? e.value : undefined; };
  const num = x => (typeof x === 'number' ? x : x != null && x !== '' && !isNaN(+x) ? +x : null);
  const r1 = x => (x == null ? null : Math.round(x * 10) / 10);
  const ign = String(val('ignitionStatus') ?? 'OFF').toUpperCase();
  const running = !/OFF|LOCK/.test(ign) && /RUN|ON|START/.test(ign);
  const WHEEL = { FRONT_LEFT: 'fl', FRONT_RIGHT: 'fr', REAR_LEFT: 'rl', REAR_RIGHT: 'rr' };
  const tyres = {}, tyre_ref = {}, tyres_low = [];
  for (const t of Array.isArray(m.tirePressure) ? m.tirePressure : []) {
    const k = WHEEL[t.vehicleWheel];
    if (!k || t.value == null) continue;
    tyres[k] = Math.round(num(t.value)) / 100; // kPa → bar
    const ref = num(t.wheelPlacardFront ?? t.wheelPlacardRear);
    if (ref) tyre_ref[k] = Math.round(ref) / 100;
  }
  for (const t of Array.isArray(m.tirePressureStatus) ? m.tirePressureStatus : []) {
    const k = WHEEL[t.vehicleWheel];
    if (k && /LOW/i.test(String(t.value))) tyres_low.push(k);
  }
  for (const k in tyres) if (!tyres_low.includes(k) && tyre_ref[k] && tyres[k] < tyre_ref[k] * 0.88) tyres_low.push(k);
  const side = x => (x === 'DRIVER' ? 'izq.' : x === 'PASSENGER' ? 'der.' : '');
  const doors = Array.isArray(m.doorStatus) ? m.doorStatus : [];
  // Solo cuenta como abierto lo que Ford marca claramente como abierto (otros modelos mandan valores raros: NOT_SUPPORTED, INVALID…)
  const isOpen = v => /OPEN|AJAR/i.test(String(v)) && !/CLOSED|NOT_?OPEN/i.test(String(v));
  const doors_open = doors.filter(d => d.value && isOpen(d.value))
    .map(d => {
      const p = d.vehiclePart || d.vehicleDoor;
      if (p === 'UNSPECIFIED_FRONT') return 'puerta delantera ' + side(d.vehicleSide);
      return DOORS_ES[p] || String(p || 'puerta').toLowerCase();
    });
  if (val('hoodStatus') && isOpen(val('hoodStatus'))) doors_open.push('capó');
  const windows_open = (Array.isArray(m.windowStatus) ? m.windowStatus : [])
    // Rango en %: unos pocos de holgura no es "abierta" (hay coches que marcan 1-4 % con la ventana subida)
    .filter(w => { const r = w.value && w.value.doubleRange; return r ? num(r.lowerBound) > 5 || num(r.upperBound) > 10 : w.value && /OPEN|BTWN|PARTIAL|VENT/i.test(String(w.value)) && !/CLOSED/i.test(String(w.value)); })
    .map(w => /ROOF|SUN/i.test(String(w.vehicleWindow)) ? 'techo solar' : 'ventana ' + (/REAR/.test(w.vehicleWindow) ? 'trasera ' : 'delantera ') + side(w.vehicleSide));
  let locked = null;
  const lk = m.doorLockStatus;
  const isLocked = v => /LOCK|SECURED/i.test(String(v)) && !/UNLOCK|UNSECURED/i.test(String(v));
  const known = v => v != null && !/UNKNOWN|UNDEFINED|INVALID|NOT_?SUPPORTED|ERROR/i.test(String(v));
  if (Array.isArray(lk)) {
    // Si viene "todas las puertas", manda esa; si no, cerrado = todas las puertas cerradas (sin contar el portón, que en
    // algunos modelos va aparte y sale "abierto" aunque el coche esté cerrado)
    const all = lk.find(d => /ALL/.test(String(d.vehicleDoor || '')) && known(d.value));
    if (all) locked = isLocked(all.value);
    else {
      const doorsK = lk.filter(d => known(d.value) && !/TAIL|TRUNK|LIFT|BOOT|HOOD/i.test(String(d.vehicleDoor || '')));
      if (doorsK.length) locked = doorsK.every(d => isLocked(d.value));
    }
  } else if (lk && known(lk.value)) locked = isLocked(lk.value);
  // Lo que manda Ford tal cual sobre cierres, puertas y ventanas (para el diagnóstico de Ajustes)
  // Comunicación con el coche: módem conectado o dormido, y las últimas órdenes (actualizar, cerrar, abrir, despertar)
  const stt = data.states || {};
  const conn = stt.deviceConnectivity && stt.deviceConnectivity.value ? { state: String(stt.deviceConnectivity.value.toState || ''), ts: Date.parse(stt.deviceConnectivity.timestamp) || null } : null;
  const cmd_states = Object.entries(stt).filter(([k]) => k !== 'deviceConnectivity').map(([k, v]) => ({
    name: k, ts: Date.parse(v && v.timestamp) || null, to: v && v.value ? String(v.value.toState || '') : '', msg: v && v.message ? String(v.message).slice(0, 120) : '' }))
    .filter(x => x.ts).sort((a, b) => b.ts - a.ts);
  const lock_ts = (() => { const x = Array.isArray(lk) ? (lk.find(d => /ALL/.test(String(d.vehicleDoor || ''))) || lk[0]) : lk; const t = x && Date.parse(x.updateTime); return t || null; })();
  const raw_locks = { doorLockStatus: m.doorLockStatus ?? null, doorStatus: m.doorStatus ?? null, windowStatus: m.windowStatus ?? null, hoodStatus: m.hoodStatus ?? null, alarmStatus: m.alarmStatus ?? null };
  const pos = val('position');
  // Ford a veces manda 0,0 (sin fix de GPS al arrancar): eso no es una posición, se descarta
  const loc = pos && pos.location && pos.location.lat != null && !(Math.abs(+pos.location.lat) < 0.01 && Math.abs(+pos.location.lon) < 0.01)
    && Math.abs(+pos.location.lat) <= 90 && Math.abs(+pos.location.lon) <= 180 ? { lat: +pos.location.lat, lon: +pos.location.lon } : null;
  // En cambio manual Ford solo informa la marcha atrás y se queda la última lectura: si es más vieja que el arranque, no vale.
  const gUpd = m.gearLeverPosition && m.gearLeverPosition.updateTime ? Date.parse(m.gearLeverPosition.updateTime) : 0;
  const iUpd = m.ignitionStatus && m.ignitionStatus.updateTime ? Date.parse(m.ignitionStatus.updateTime) : 0;
  const gearRaw = gUpd && iUpd && gUpd < iUpd - 60e3 ? null : val('gearLeverPosition');
  let dataTs = 0;
  for (const k of ['ignitionStatus', 'position', 'odometer', 'fuelLevel', 'batteryVoltage']) {
    const t = m[k] && m[k].updateTime ? Date.parse(m[k].updateTime) : 0;
    if (t > dataTs) dataTs = t;
  }
  const brake = val('brakePedalStatus');
  return {
    ts: Date.now(),
    data_ts: dataTs || null,
    source: 'ford',
    odometer_km: r1(num(val('odometer'))),
    fuel_pct: num(val('fuelLevel')) != null ? r1(Math.min(100, num(val('fuelLevel')))) : null,
    range_km: num(val('fuelRange')) != null ? Math.round(num(val('fuelRange'))) : null,
    // Con el motor apagado, más de 13,2 V es la tensión de carga que quedó al apagar, no la de reposo: no vale
    battery_v: (() => { const v = num(val('batteryVoltage')); if (v == null) return null; const off = /OFF/i.test(String(val('ignitionStatus') || '')); return off && v > 12.9 ? null : Math.round(v * 100) / 100; })(),
    tyres,
    tyre_ref,
    tyres_low,
    locked,
    lock_ts,
    conn,
    cmd_states,
    doors_open,
    windows_open,
    raw_locks,
    ignition: running ? 'run' : 'off',
    ignition_raw: ign,
    battery_soc: num(val('batteryStateOfCharge')),
    parking_brake: val('parkingBrakeStatus') ? /ON|ENGAGED/i.test(String(val('parkingBrakeStatus'))) : null,
    alarm: val('alarmStatus') || null,
    indicators: parseIndicators(m.indicators),
    speed_kmh: running ? Math.round((num(val('speed')) || 0) * 3.6) : 0, // Ford la manda en m/s
    gear: running ? (GEARS[String(gearRaw).toUpperCase()] ?? gearRaw ?? gearFrom(Math.round((num(val('speed')) || 0) * 3.6), num(val('engineSpeed')))) : null,
    rpm: running ? Math.round(num(val('engineSpeed')) || 0) : 0,
    // Par que manda Ford ("torqueAtTransmission"). Se guarda tal cual pero NO se usa para calcular potencia:
    // con datos reales no cuadra con las vueltas ni con el acelerador (628 N·m al 22 % en 2ª, 356 N·m sin acelerar),
    // así que no es el par del motor en ese momento.
    torque_nm: running && num(val('torqueAtTransmission')) > 0 && num(val('torqueAtTransmission')) < 700 ? Math.round(num(val('torqueAtTransmission'))) : null,
    throttle_pct: running ? Math.round(num(val('acceleratorPedalPosition')) || 0) : 0,
    brake_pct: running && (brake === true || /ON|APPLIED|PRESS/i.test(String(brake))) ? 100 : 0,
    oil_c: num(val('engineOilTemp')),
    coolant_c: num(val('engineCoolantTemp')),
    outside_c: num(val('outsideTemperature') ?? val('ambientTemp')),
    oil_life_pct: num(val('oilLifeRemaining')),
    location: loc,
    metrics_count: Object.keys(m).length
  };
}

// Pide al coche que se despierte y mande datos nuevos (como hace la app de Ford al abrirla).
// Limitado a una vez cada 10 minutos para no gastar batería.
// PIN para abrir el coche: aparte de la contraseña de la app (que va también en el atajo de Siri).
// Se guarda solo su huella (SHA-256 con sal) y tras 5 fallos se bloquea 15 minutos.
async function pinHash(salt, pin) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function hasPin(env) { return !!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'unlock_pin'").first()); }
async function checkPin(env, pin) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'unlock_pin'").first();
  if (!row) throw httpError('Para abrir el coche desde la app primero crea un PIN en Ajustes.', 403);
  const fr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'pin_fail'").first();
  const fail = fr ? JSON.parse(fr.v) : { n: 0, until: 0 };
  if (fail.until > Date.now()) throw httpError(`Demasiados intentos. Prueba otra vez en ${Math.ceil((fail.until - Date.now()) / 60e3)} min.`, 429);
  const o = JSON.parse(row.v);
  if (!pin || (await pinHash(o.salt, String(pin))) !== o.hash) {
    const n = (fail.n || 0) + 1;
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('pin_fail', ?)").bind(JSON.stringify({ n: n >= 5 ? 0 : n, until: n >= 5 ? Date.now() + 15 * 60e3 : 0 })).run();
    throw httpError(n >= 5 ? 'PIN incorrecto. Bloqueado 15 minutos.' : `PIN incorrecto (quedan ${5 - n} intentos).`, 403);
  }
  await env.DB.prepare("DELETE FROM kv WHERE k = 'pin_fail'").run();
}
async function setPin(env, b) {
  const pin = String(b.pin || '');
  if (!/^\d{4,8}$/.test(pin)) throw httpError('El PIN tiene que ser de 4 a 8 números.', 400);
  if (await hasPin(env)) await checkPin(env, b.old_pin);
  const salt = crypto.randomUUID();
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('unlock_pin', ?)").bind(JSON.stringify({ salt, hash: await pinHash(salt, pin), at: Date.now() })).run();
  return { ok: true };
}

// Cerrar o abrir el coche a distancia (mismas órdenes que la app de Ford). Después se pide el estado para confirmarlo.
async function fordLock(env, lock) {
  if (src(env) !== 'ford') throw httpError('Solo funciona con el coche real conectado.', 409);
  const f = await fordTokens(env);
  let r, tried = [];
  for (const type of lock ? ['lock', 'remoteLock'] : ['unlock', 'remoteUnlock']) {
    r = await fetch(`${FORD.TMC}/v1/command/vehicles/${f.vin}/commands`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + f.tmc, 'content-type': 'application/json', 'user-agent': FORD.UA },
      body: JSON.stringify({ properties: {}, tags: {}, type, wakeUp: true })
    });
    tried.push(type + ' ' + r.status);
    if (r.ok || (r.status !== 400 && r.status !== 404 && r.status !== 422)) break;
  }
  try {
    const lg = await env.DB.prepare("SELECT v FROM kv WHERE k = 'refresh_log'").first();
    const a = lg ? JSON.parse(lg.v) : [];
    a.push({ ts: Date.now(), http: r.status, why: lock ? 'cerrar' : 'abrir' });
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('refresh_log', ?)").bind(JSON.stringify(a.slice(-12))).run();
  } catch (e) {}
  if (!r.ok) throw httpError(`Ford no ha aceptado la orden (${tried.join(', ')}).`, 502);
  // Durante unos minutos se le pregunta a menudo para ver el resultado
  const st = await loadState(env); st.pollUntil = Date.now() + 240e3; await stateStmt(env.DB, st).run();
  await env.DB.prepare("DELETE FROM kv WHERE k = 'live_cache'").run();
  return { ok: true, sent_at: Date.now() };
}

async function fordRefresh(env, opts = {}) {
  if (src(env) !== 'ford') return { ok: false, error: 'Solo funciona con el coche real conectado.' };
  const last = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_refresh_at'").first();
  const wait = last ? (opts.auto ? (opts.every || 115e3) : 600e3) - (Date.now() - Number(last.v)) : 0;
  if (opts.auto && wait > 0) return { ok: false };
  if (wait > 0) return { ok: false, error: `Ya se pidió hace poco. Espera ${Math.ceil(wait / 60e3)} min para no gastar batería.` };
  const f = await fordTokens(env);
  const r = await fetch(`${FORD.TMC}/v1/command/vehicles/${f.vin}/commands`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tmc, 'content-type': 'application/json', 'user-agent': FORD.UA },
    body: JSON.stringify({ properties: {}, tags: {}, type: 'statusRefresh', wakeUp: !opts.auto || !!opts.wake })
  });
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('ford_refresh_at', ?)").bind(String(Date.now())).run();
  await env.DB.prepare("DELETE FROM kv WHERE k = 'live_cache'").run();
  try { // registro de las últimas peticiones (para el diagnóstico de Ajustes)
    const lg = await env.DB.prepare("SELECT v FROM kv WHERE k = 'refresh_log'").first();
    const a = lg ? JSON.parse(lg.v) : [];
    a.push({ ts: Date.now(), http: r.status, why: opts.why || (opts.auto ? (opts.wake ? 'aparcado' : 'en marcha') : 'botón') });
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('refresh_log', ?)").bind(JSON.stringify(a.slice(-12))).run();
  } catch (e) {}
  if (!r.ok) return { ok: false, error: `Ford no ha aceptado la petición (HTTP ${r.status}).` };
  return { ok: true };
}

// ---------- Color del coche: lo que Ford tiene apuntado para tu bastidor (el mismo dato que usa su app) ----------
const PAINTS = [ // de más concreto a más general
  ['#3a3f47', /magn[eé]tic|carboniz|lead ?foot|graphite|grafito|antracit|metropolis|gris oscuro|dark gr[ae]y|shadow gr[ae]y/i],
  ['#16181c', /negro|black|agate|absolute|panther|ebony|shadow black|nero/i],
  ['#e9ebee', /blanco|white|frozen|oxford|arctic|star white|platinum|bianco/i],
  ['#1f5fd1', /azul|blue|performance|deep impact|desert island|velocity|kona|lightning|grabber|atlas|chrome blue|blazer/i],
  ['#c8102e', /rojo|red|race|lucid|ruby|rapid|magma|rosso/i],
  ['#ff6a13', /naranja|orange|fury|ember|mango/i],
  ['#f2c200', /amarillo|yellow|luxe|giallo/i],
  ['#2f7d4f', /verde|green|eruption|verde/i],
  ['#8a9099', /gris|gr[ae]y|silver|plata|moondust|solar|iconic|diffused|polymetal|argento/i]
];
function paintHex(name) { const n = String(name || ''); const p = PAINTS.find(([, re]) => re.test(n)); return p ? p[0] : null; }
async function fordPaint(env) {
  const f = await fordTokens(env);
  const r = await fetch('https://api.vehicle.ford.com/api/fpcpl-user-garage-service/v1/user/garage', { headers: {
    'auth-token': f.cat, 'application-id': FORD.APP_ID, 'country-code': FORD.COUNTRY, locale: FORD.LOCALE, 'user-agent': FORD.UA, accept: 'application/json' } });
  if (!r.ok) throw httpError('Ford no ha dado los datos del coche (HTTP ' + r.status + ')', 502);
  const g = await r.json();
  // El coche de este bastidor dentro de la respuesta, y cualquier campo que hable de color o pintura
  let veh = null;
  const walk = o => { if (!o || typeof o !== 'object' || veh) return; if (Object.values(o).some(v => typeof v === 'string' && v.toUpperCase() === f.vin)) { veh = o; return; } Object.values(o).forEach(walk); };
  walk(g);
  const found = [];
  const look = (o, path) => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) {
    const kp = path ? path + '.' + k : k;
    if (/colou?r|paint/i.test(k) && v != null && typeof v !== 'object') found.push([kp, String(v)]);
    else if (/colou?r|paint/i.test(k) && typeof v === 'object') for (const [k2, v2] of Object.entries(v || {})) if (typeof v2 === 'string') found.push([kp + '.' + k2, v2]);
    if (typeof v === 'object') look(v, kp);
  } };
  look(veh || g, '');
  const named = found.find(([, v]) => paintHex(v)) || found[0] || null;
  const out = { at: Date.now(), name: named ? named[1] : null, hex: named ? paintHex(named[1]) : null, fields: found.slice(0, 12),
    keys: veh ? Object.keys(veh).slice(0, 60) : [] };
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('paint', ?)").bind(JSON.stringify(out)).run();
  if (out.hex) { // solo si no lo has elegido tú a mano
    const cur = await carConfig(env);
    if (cur.color_src !== 'user') await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('car_cfg', ?)").bind(JSON.stringify({ ...cur, color: out.hex, color_src: 'ford', color_name: out.name })).run();
  }
  return out;
}

async function fordConnect(env, b) {
  if (!b || typeof b.cat_refresh !== 'string' || typeof b.vin !== 'string' || b.vin.length !== 17) throw httpError('Faltan los datos de Ford', 400);
  const f = { cat: typeof b.cat === 'string' ? b.cat : null, cat_refresh: b.cat_refresh, vin: b.vin.toUpperCase(), connected_at: Date.now() };
  f.cat_exp = f.cat ? jwtExp(f.cat) : 0;
  await fordSave(env, f);
  let car;
  try { car = await fordCar(env); }
  catch (e) { return { ok: false, error: e.message + ((await fordLoad(env)).error ? ' · ' + (await fordLoad(env)).error : '') }; }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('source', 'ford')").run();
  try { await fordPaint(env); } catch (e) { console.error('color', e); }
  ready = false;
  return {
    ok: true,
    summary: { fuel_pct: car.fuel_pct, range_km: car.range_km, odometer_km: car.odometer_km, battery_v: car.battery_v, ignition: car.ignition_raw, fields: car.metrics_count }
  };
}

async function fordStatus(env) {
  const f = await fordLoad(env);
  const raw = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_raw'").first();
  return {
    source: src(env), connected: !!(f && f.cat_refresh), vin_end: f && f.vin ? f.vin.slice(-6) : null,
    connected_at: f && f.connected_at, error: f && f.error,
    health: await (async () => { const h = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_health'").first(); return h ? JSON.parse(h.v) : null; })(),
    last_data: await (async () => { const r = await env.DB.prepare('SELECT MAX(ts) AS t FROM snapshots').first(); return r ? r.t : null; })(),
    metrics: raw ? Object.keys(JSON.parse(raw.v).metrics || {}) : []
  };
}

// Coche simulado: función pura del tiempo, así el histórico es coherente.
function mockCar(now) {
  const BASE = Date.UTC(2026, 9, 1);
  const DAY = 86400e3;
  const local = now + tzOff(now); // hora de España (verano o invierno)
  const days = Math.floor((local - BASE) / DAY);
  const minF = ((local - BASE) % DAY) / 60000;
  const trips = [[450, 20, 20], [960, 25, 25]]; // inicio (min), duración (min), km
  const rnd = d => Math.abs((Math.sin(d * 12.9898) * 43758.5453) % 1);
  const factor = d => 0.072 + 0.018 * rnd(d); // l/km

  let todayKm = 0, driving = false, tripMin = 0, sinceEnd = 9999, pos = 0;
  trips.forEach(([start, dur, km], i) => {
    if (minF >= start + dur) { todayKm += km; sinceEnd = Math.min(sinceEnd, minF - start - dur); pos = i === 0 ? 1 : 0; }
    else if (minF >= start) { const q = (minF - start) / dur; todayKm += km * q; driving = true; tripMin = minF - start; pos = i === 0 ? q : 1 - q; }
  });
  if (minF < trips[0][0]) sinceEnd = minF + 1440 - (trips[1][0] + trips[1][1]);

  let used = 0;
  for (let d = 0; d < days; d++) used += 45 * factor(d);
  used += todayKm * factor(days);
  const usable = TANK_L * 0.8;
  const fuel = 95 - ((used % usable) / TANK_L) * 100;

  const outside = Math.round(12 + 6 * Math.sin((minF / 1440 - 0.375) * 2 * Math.PI));
  const t = now / 1000;
  let speed = 0, gear = 0, rpm = 0, throttle = 0, brake = 0, oil, coolant;
  if (driving) {
    speed = Math.max(0, Math.min(140, Math.round(55 + 35 * Math.sin(t / 37) + 15 * Math.sin(t / 9))));
    gear = speed < 15 ? 1 : speed < 30 ? 2 : speed < 50 ? 3 : speed < 70 ? 4 : speed < 95 ? 5 : 6;
    rpm = Math.round(800 + speed * [0, 110, 65, 47, 37, 30, 25][gear] + (Math.sin(t / 3) > 0.9 ? 1800 : 0));
    throttle = Math.max(0, Math.min(100, Math.round(20 + 25 * Math.sin(t / 5))));
    brake = throttle < 8 ? 30 : 0;
    oil = Math.round(Math.min(98, outside + tripMin * 6));
    coolant = Math.round(Math.min(92, outside + tripMin * 9));
  } else {
    oil = Math.round(outside + (90 - outside) * Math.exp(-sinceEnd / 40));
    coolant = Math.round(outside + (88 - outside) * Math.exp(-sinceEnd / 35));
  }

  const A = [41.0763, 1.1416], B = [41.1105, 1.1442];
  const lat = A[0] + (B[0] - A[0]) * pos;
  const lon = A[1] + (B[1] - A[1]) * pos + 0.012 * Math.sin(pos * Math.PI);
  const rr = +(2.45 - (days % 20) * 0.02).toFixed(2);
  const base = 12.62 - 0.06 * rnd(days + 7);
  const battery = driving ? 14.2 : base - Math.min(0.15, sinceEnd / 8000);

  return {
    ts: now,
    source: 'mock',
    odometer_km: Math.round((17000 + days * 45 + todayKm) * 10) / 10,
    fuel_pct: Math.round(fuel * 10) / 10,
    range_km: Math.round((fuel / 100) * TANK_L / factor(days)),
    battery_v: Math.round(battery * 100) / 100,
    tyres: { fl: 2.5, fr: 2.5, rl: 2.45, rr },
    locked: !driving,
    doors_open: [],
    windows_open: [],
    ignition: driving ? 'run' : 'off',
    speed_kmh: speed, gear, rpm,
    throttle_pct: throttle, brake_pct: brake,
    oil_c: oil, coolant_c: coolant, outside_c: outside,
    location: { lat: +lat.toFixed(5), lon: +lon.toFixed(5) }
  };
}

// Testigos del cuadro que algunos coches (p. ej. el Focus Mk4) mandan a Ford en "indicators"
const IND_NAMES = {
  checkEngine: 'Testigo de motor (avería)', malfunctionIndicator: 'Testigo de motor (avería)', engineMalfunction: 'Testigo de motor (avería)', mil: 'Testigo de motor (avería)',
  oilPressure: 'Presión de aceite', lowOilPressure: 'Presión de aceite', oilLevel: 'Nivel de aceite', engineOilLevel: 'Nivel de aceite',
  engineCoolantTemp: 'Temperatura del motor alta', engineOverheat: 'Temperatura del motor alta', coolantLevel: 'Nivel de refrigerante',
  batteryCharge: 'Carga de batería', chargingSystem: 'Carga de batería', lowBattery: 'Batería baja',
  brakeSystem: 'Sistema de frenos', brakeFluid: 'Líquido de frenos', antilockBrake: 'ABS', abs: 'ABS', brakeWear: 'Desgaste de pastillas',
  airbag: 'Airbag', restraint: 'Airbag / pretensores', tirePressure: 'Presión de neumáticos', lowTirePressure: 'Presión de neumáticos', tpms: 'Presión de neumáticos',
  lowFuel: 'Poca gasolina', washerFluid: 'Líquido limpiaparabrisas', lowWasherFluid: 'Líquido limpiaparabrisas',
  serviceDue: 'Revisión pendiente', oilChange: 'Cambio de aceite', powerSteering: 'Dirección asistida', steering: 'Dirección', tractionControl: 'Control de tracción',
  electronicStabilityControl: 'Control de estabilidad', esc: 'Control de estabilidad', particulateFilter: 'Filtro de partículas', dpf: 'Filtro de partículas',
  glowPlug: 'Calentadores', transmission: 'Cambio', adaptiveCruiseControl: 'Control de crucero adaptativo', cruiseControl: 'Control de crucero',
  laneKeeping: 'Asistente de carril', parkAid: 'Ayuda de aparcamiento', frontCollision: 'Aviso de colisión', blindSpot: 'Ángulo muerto',
  // Nombres que manda Ford en el Focus Mk4 (y otros modelos conectados)
  airFilterMinder: 'Filtro de aire sucio', airSuspensionRideControlFault: 'Fallo de la suspensión', allWheelDriveDisabled: 'Tracción total desactivada',
  antiTheft: 'Antirrobo', antilockBrake: 'ABS', blindSpotDetection: 'Detector de ángulo muerto', brakeWarning: 'Testigo de frenos',
  chargeSystemFault: 'Fallo de carga de la batería (alternador)', checkFuelCap: 'Tapón de gasolina mal cerrado', checkFuelFillInlet: 'Boca de llenado mal cerrada',
  electronicParkingBrakeWarning: 'Freno de mano eléctrico', engineCoolantOverTemp: 'Motor demasiado caliente', fastenSeatBeltWarning: 'Cinturón sin abrochar',
  forwardCollisionWarning: 'Aviso de colisión frontal', fuelDoorOpen: 'Tapa de gasolina abierta', hillStartAssistWarning: 'Asistente de arranque en pendiente',
  lowEngineOilPressure: 'Presión de aceite baja', lowFuelLevel: 'Poca gasolina', lowWasherFluidLevel: 'Poco líquido limpiaparabrisas', malfunctionIndicatorLight: 'Testigo de motor (avería)',
  outsideTempLow: 'Riesgo de hielo', parkAidMalfunction: 'Fallo de los sensores de aparcamiento', passiveEntryPassiveStartWarning: 'Llave no detectada',
  powertrainMalfunction: 'Fallo del motor o del cambio', restraintsIndicatorWarning: 'Airbag', serviceSteering: 'Revisar dirección', serviceSoon: 'Revisión pronto',
  tirePressureMonitorSystemWarning: 'Presión de neumáticos', tractionControlDisabled: 'Control de tracción desconectado', tractionControlEvent: 'Control de tracción actuando',
  transmissionWarning: 'Aviso del cambio', waterInFuel: 'Agua en el combustible', headlampWarning: 'Faro fundido', bulbFailure: 'Bombilla fundida', lampFailure: 'Bombilla fundida',
  stopStartWarning: 'Start-stop', laneKeepingAid: 'Asistente de carril', trailerBrake: 'Freno del remolque', electricTrailerBrakeConnection: 'Freno del remolque'
};
// Los que son de asistencia (no avería): se enseñan si fallan, pero no se avisa al móvil por estar activos
const IND_INFO = /cruise|lane|parkAid(?!Malfunction)|blindSpotDetection|collision|beam|fog|turn|seatBelt|antiTheft|tractionControlEvent|stopStart|diesel|trailer|allWheel|airSuspension|xev|charger(?!SystemFault)/i;
function parseIndicators(ind) {
  if (!ind || typeof ind !== 'object') return null;
  const on = [];
  for (const [k, v0] of Object.entries(ind)) {
    const v = v0 && typeof v0 === 'object' && 'value' in v0 ? v0.value : v0;
    const val = v && typeof v === 'object' ? (v.value ?? v.state ?? v.status ?? JSON.stringify(v)) : v;
    const active = val === true || /^(ON|TRUE|ACTIVE|WARNING|FAULT|ALERT|1|LOW|HIGH)$/i.test(String(val)) || /WARN|FAULT|FAIL|LOW/i.test(String(val));
    if (!active) continue;
    const name = IND_NAMES[k] || k.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()).trim();
    on.push({ key: k, name, value: String(val).slice(0, 30), info: IND_INFO.test(k) && !/FAULT|FAIL|WARN/i.test(String(val)), ts: v0 && v0.updateTime ? Date.parse(v0.updateTime) || null : null });
  }
  return { on, total: Object.keys(ind).length };
}

function carAlerts(c) {
  const running = c.ignition !== 'off';
  const out = {};
  for (const k in c.tyres || {}) {
    const v = c.tyres[k];
    const low = Array.isArray(c.tyres_low) ? c.tyres_low.includes(k) : v != null && v < TYRE_MIN;
    const ref = c.tyre_ref && c.tyre_ref[k] ? `, recomendada ${fmt(c.tyre_ref[k], 2)}` : '';
    if (low) out['tyre_' + k] = `Presión baja en la rueda ${TYRE_NAMES[k] || k} (${fmt(v, 2)} bar${ref})`;
  }
  if (!running && c.battery_v != null && c.battery_v < BATT_MIN) out.batt = `Batería de 12 V baja (${fmt(c.battery_v, 1)} V)`;
  if (!running && c.locked === false) out.unlocked = 'El coche está aparcado sin cerrar';
  const open = [...(c.doors_open || []), ...(c.windows_open || [])];
  if (!running && open.length) out.open = 'Abierto: ' + open.join(', ');
  for (const i of (c.indicators && c.indicators.on) || []) if (!i.info) out['ind_' + i.key] = `Testigo encendido: ${i.name}${/^(ON|TRUE|1)$/i.test(i.value) ? '' : ' (' + i.value.toLowerCase() + ')'}`;
  if (c.fuel_pct != null && c.fuel_pct < FUEL_MIN) out.fuel = `Queda poco combustible (${Math.round(c.fuel_pct)} %, unos ${c.range_km} km)`;
  return out;
}

// ---------- Procesado: histórico, repostajes, trayectos, avisos ----------

function newState() {
  return { last: null, snapFuel: null, trip: null, alerts: [], unlockedSince: null };
}

async function loadState(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'state'").first();
  return row ? { ...newState(), ...JSON.parse(row.v) } : newState();
}

function stateStmt(db, st) {
  return db.prepare("INSERT OR REPLACE INTO kv VALUES ('state', ?)").bind(JSON.stringify(st));
}

function processCar(db, st, c, opts = {}) {
  const stmts = [], notes = [];
  const running = c.ignition !== 'off';
  const gap = running ? (opts.gapDriving || GAP_DRIVING_S) : (opts.gapParked || GAP_PARKED_S);
  const ignChanged = st.last && (st.last.ignition !== 'off') !== running;

  // Histórico y repostajes
  const sameData = c.data_ts && st.last && st.last.dts === c.data_ts && c.ts - st.last.ts < 1800e3;
  if ((!st.last || c.ts - st.last.ts >= gap * 1000 || ignChanged) && !(sameData && !ignChanged)) {
    stmts.push(db.prepare('INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?, ?)')
      .bind(c.ts, c.odometer_km, c.fuel_pct, c.battery_v, JSON.stringify(c)));
    if (st.snapFuel != null && c.fuel_pct - st.snapFuel >= 15) {
      const litres = round(((c.fuel_pct - st.snapFuel) / 100) * TANK_L, 1);
      stmts.push(db.prepare('INSERT OR REPLACE INTO refuels (ts, odometer, fuel_before, fuel_after, litres) VALUES (?, ?, ?, ?, ?)')
        .bind(c.ts, c.odometer_km, st.snapFuel, c.fuel_pct, litres));
      notes.push({ title: 'Repostaje detectado', body: `Unos ${fmt(litres, 1)} L. Toca para apuntar el precio.`, url: '#datos', tag: 'refuel' });
      st.newRefuel = { ts: c.ts, litres, lat: c.location?.lat, lon: c.location?.lon };
      st.fullEst = 0; // depósito lleno: se empieza a contar de cero
    }
    st.snapFuel = c.fuel_pct;
    st.last = { ts: c.ts, ignition: c.ignition, dts: c.data_ts || null };
  }

  // Trayectos
  if (running) {
    if (!st.trip) {
      if (opts.guard && guardActive(opts.guard, c.ts)) {
        notes.push({ title: '⚠️ El coche se ha encendido', body: `${CAR_LABEL === 'Tu coche' ? 'Tu coche' : CAR_LABEL} se ha puesto en marcha a las ${hhmm(c.ts)}. Si no eres tú, revisa dónde está.`, url: '#estado', tag: 'guard', urgent: true });
      }
      if (c.tyres && !c.track && (c.coolant_c ?? c.oil_c ?? 99) < 45) st.coldTyres = { ts: c.data_ts || c.ts, ...c.tyres };
      st.trip = {
        start_ts: c.data_ts && c.data_ts < c.ts ? c.data_ts : c.ts, start_odo: c.odometer_km, start_fuel: c.fuel_pct, start_oil: c.oil_c ?? c.coolant_c,
        start: c.location ? [c.location.lat, c.location.lon] : null, track: !!c.track && !c.track.auto,   // solo el modo circuito puesto a mano; el automático (aparcado dentro) se decide por el recorrido
        pts: [], n: 0, spd: 0, thr: 0, hi: 0, max_speed: 0, max_rpm: 0, max_oil: 0, warm: false, moving: 0, last_dts: 0
      };
    }
    const t = st.trip;
    // Solo cuentan las lecturas nuevas (Ford repite la última hasta que el coche manda otra)
    const fresh = !c.data_ts || c.data_ts !== t.last_dts;
    t.last_dts = c.data_ts || 0;
    if (fresh) {
    t.n++;
    if ((c.speed_kmh || 0) > 0) t.moving = (t.moving || 0) + 1;
    t.spd += c.speed_kmh || 0;
    t.thr += c.throttle_pct || 0;
    if ((c.rpm || 0) >= 4000) t.hi++;
    t.max_speed = Math.max(t.max_speed, c.speed_kmh || 0);
    t.max_rpm = Math.max(t.max_rpm, c.rpm || 0);
    t.max_oil = Math.max(t.max_oil, c.oil_c ?? c.coolant_c ?? 0);
    t.end_ts = c.ts; t.end_odo = c.odometer_km; t.end_fuel = c.fuel_pct;
    if (c.location) {
      t.end = [c.location.lat, c.location.lon];
      const lp = t.pts[t.pts.length - 1];
      const pts_ts = c.data_ts || c.ts;
      if (!lp || pts_ts - lp[3] >= POINT_GAP_S * 1000) t.pts.push([c.location.lat, c.location.lon, c.speed_kmh || 0, pts_ts]);
    }
    }
    const warmT = c.oil_c ?? c.coolant_c, warmMax = c.oil_c != null ? OIL_WARM : 85;
    if (!t.warm && t.start_oil != null && t.start_oil < 60 && warmT >= warmMax) {
      t.warm = true;
      notes.push({ title: 'Motor a temperatura', body: `${c.oil_c != null ? 'Aceite' : 'Refrigerante'} a ${warmT} °C. Ya puedes apretar.`, url: '#motor', tag: 'warm' });
    }
  } else if (st.trip) {
    const t = st.trip;
    const endOdo = c.odometer_km ?? t.end_odo;
    // El cuentakilómetros va en km enteros: en trayectos cortos se usa la distancia GPS entre los puntos
    const gp = [t.start, ...t.pts.map(p => [p[0], p[1]]), c.location ? [c.location.lat, c.location.lon] : null].filter(Boolean);
    let gps = 0; for (let i = 1; i < gp.length; i++) gps += distKm(gp[i - 1][0], gp[i - 1][1], gp[i][0], gp[i][1]);
    const odoKm = endOdo - t.start_odo;
    const km = round(odoKm >= 2 ? odoKm : Math.max(odoKm, gps * 1.2), 1); // ×1,2: las calles no van en línea recta
    if (km >= 0.15) {
      if (c.data_ts && c.data_ts > t.start_ts) t.end_ts = c.data_ts; // hora real a la que se apagó
      const dur = Math.max(60, Math.round((t.end_ts - t.start_ts) / 1000));
      const noLive = !t.moving; // el coche no mandó nada en marcha: sin velocidad ni rpm reales
      // El aforador no es lineal: se corrige con el factor calibrado en los repostajes (litros reales / litros según aforador)
      let usedL = Math.max(0, ((t.start_fuel - (c.fuel_pct ?? t.end_fuel)) / 100) * TANK_L) * (opts.fuelFactor || 1);
      // Recién lleno, el aforador se queda clavado en 100 % los primeros 30-60 km: se estima con tu consumo medio
      // y, cuando por fin baja, se resta lo ya estimado para no contarlo dos veces
      const endF = c.fuel_pct ?? t.end_fuel, ref = opts.refL100 || 7.5;
      if (t.start_fuel >= 99) {
        const est = km * ref / 100;
        if (endF >= 99) { usedL = est; st.fullEst = (st.fullEst || 0) + est; }
        else { usedL = Math.max(est * 0.5, usedL - (st.fullEst || 0)); st.fullEst = 0; }
      } else st.fullEst = 0;
      // Trayecto corto: el aforador va a saltos y uno de 1-2 km puede salir a 30 l/100. Se acota entre la mitad y 2,2 veces
      // tu consumo medio (en frío gasta más, pero no tanto); al llenar el depósito se reparte con los litros reales.
      if (km < 10 && km > 0) usedL = Math.min(km * ref * 2.2 / 100, Math.max(km * ref * 0.5 / 100, usedL));
      const pts = dropStaleStart(t.pts.slice());
      if (c.location) pts.push([c.location.lat, c.location.lon, 0, c.data_ts || c.ts]);
      const end = c.location ? [c.location.lat, c.location.lon] : t.end;
      const sess = tripCircuit(t, pts, c);
      stmts.push(db.prepare(`INSERT INTO trips (start_ts, end_ts, start_odo, end_odo, km, duration_s, avg_speed, max_speed,
          max_rpm, max_oil, avg_throttle, rpm_high_pct, fuel_used_l, start_lat, start_lon, end_lat, end_lon, points, track, circuit)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(t.start_ts, t.end_ts, t.start_odo, endOdo, km, dur, Math.round(km / (dur / 3600)), noLive ? null : t.max_speed,
          noLive ? null : t.max_rpm, Math.max(t.max_oil, c.oil_c ?? c.coolant_c ?? 0), noLive ? null : Math.round(t.thr / Math.max(1, t.n)), noLive ? null : Math.round((t.hi / Math.max(1, t.n)) * 100), round(usedL, 2),
          pts.length && t.pts.length && pts[0] !== t.pts[0] ? pts[0][0] : t.start?.[0] ?? pts[0]?.[0] ?? null, pts.length && t.pts.length && pts[0] !== t.pts[0] ? pts[0][1] : t.start?.[1] ?? pts[0]?.[1] ?? null, end?.[0] ?? null, end?.[1] ?? null, JSON.stringify(pts), sess.track ? 1 : 0, sess.circuit));
    }
    st.trip = null;
    if (c.location) st.parked = { ts: c.ts, lat: c.location.lat, lon: c.location.lon };
    st.parkChecks = PARK_CHECKS_S.map(x => (c.data_ts || c.ts) + x * 1000);
  } else if (opts.guard && c.location && st.parked && distKm(st.parked.lat, st.parked.lon, c.location.lat, c.location.lon) > 0.3 && !st.movedAlerted) {
    st.movedAlerted = true;
    notes.push({ title: '⚠️ El coche se ha movido', body: 'Se ha desplazado más de 300 m con el motor apagado (¿grúa?). Revisa la ubicación.', url: '#estado', tag: 'moved', urgent: true });
  }
  if (running) st.movedAlerted = false;

  // Llegada / salida de un circuito
  // Solo cuenta si se queda dentro: aparcado en el recinto o 5 lecturas seguidas en marcha (no al pasar por al lado).
  const circ = circuitAt(c.location);
  const key = circ ? (circ.group || circ.id) : null;
  st.circuitPolls = key && key === st.circuitKey ? (st.circuitPolls || 0) + 1 : key ? 1 : 0;
  st.circuitKey = key;
  const settled = circ && (!running || st.circuitPolls >= 5);
  if (settled && st.circuit !== key && !opts.silent) {
    notes.push({ title: '🏁 ' + (circ.group === 'nring' ? 'Nürburgring' : circ.name), body: 'Modo circuito activado: sin avisos de presión y trayectos guardados como circuito.', url: '#viajes', tag: 'circuit' });
  }
  if (settled) st.circuit = key; else if (!circ) st.circuit = null;
  if (circ && st.trip) {
    st.trip.zones = [...new Set([...(st.trip.zones || []), circ.id])];
    st.trip.circuit = circ.group ? null : circ.name;
  }

  // Avisos (solo cuando aparecen)
  const allShut = c.locked && !(c.doors_open || []).length && !(c.windows_open || []).length;
  if (st.parkChecks && (allShut || (c.ignition && c.ignition !== 'off'))) st.parkChecks = null; // ya cerrado del todo (o vuelve a arrancar)
  const cur = carAlerts(c);
  if (cur.unlocked || cur.open) {
    st.unlockedSince = st.unlockedSince || c.ts;
    // Margen tras aparcar: la lectura de "apagado" llega con la puerta aún abierta
    if (c.ts - st.unlockedSince < UNLOCKED_GRACE_S * 1000) { delete cur.unlocked; delete cur.open; }
  } else st.unlockedSince = null;
  if (c.track) for (const k in cur) if (k.startsWith('tyre_')) delete cur[k];
  for (const k in cur) {
    if (!st.alerts.includes(k)) notes.push({ title: CAR_LABEL, body: cur[k], url: '#estado', tag: k, explain: true });
  }
  st.alerts = Object.keys(cur);
  return { stmts, notes };
}

async function ingest(env, car, st) {
  st = st || await loadState(env);
  applyTyrePrefs(car, await getTyrePrefs(env));
  const guard = await getGuard(env);
  const ff = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
  let refL100 = null;
  if (st.trip) { // consumo medio reciente (sin circuito), para cuando el aforador está clavado en lleno
    try { const q = await env.DB.prepare('SELECT SUM(fuel_used_l) l, SUM(km) km FROM trips WHERE COALESCE(track, 0) = 0 AND fuel_used_l > 0 AND km >= 3 AND start_ts > ?').bind(Date.now() - 60 * 864e5).first(); if (q && q.km > 50) refL100 = q.l / q.km * 100; } catch (e) {}
  }
  const { stmts, notes } = processCar(env.DB, st, car, { guard, fuelFactor: ff ? Number(ff.v) : 1, refL100 });
  if (car.ignition === 'off' && car.location && !st.parked) {
    st.parked = { ts: car.data_ts || car.ts, lat: car.location.lat, lon: car.location.lon };
    const has = await env.DB.prepare("SELECT 1 AS x FROM kv WHERE k = 'parking'").first();
    if (!has) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('parking', ?)").bind(JSON.stringify({ ...st.parked, note: null, timer_at: null })));
  }
  if (st.trip == null && st.parked && st.parked.ts === car.ts) {
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('parking', ?)").bind(JSON.stringify({ ...st.parked, note: null, timer_at: null })));
  }
  const nr = st.newRefuel;
  delete st.newRefuel;
  if (nr) {
    // Foto del surtidor hecha antes de que el coche avisara del repostaje
    const pend = await env.DB.prepare("SELECT v FROM kv WHERE k = 'pending_pump'").first();
    if (pend) {
      const pp = JSON.parse(pend.v);
      if (nr.ts - pp.ts < 12 * 3600e3 && nr.ts - pp.ts > -3600e3) {
        nr.pump = pp;
        const ix = notes.findIndex(x => x.tag === 'refuel'); if (ix >= 0) notes.splice(ix, 1);
        notes.push({ title: 'Repostaje apuntado', body: `${fmt(pp.litres, 2)} L a ${fmt(pp.price_l, 3)} €/L = ${fmt(pp.total, 2)} € (de la foto del surtidor).`, url: '#datos', tag: 'refuel' });
        nr.done = true;
      }
    }
  }
  if (nr && nr.lat != null) { try { await refuelZone(env, nr.ts, nr.lat, nr.lon); } catch (e) { console.error('zona repostaje', e); } }
  if (nr && !nr.done && nr.lat != null) {
    try {
      const type = await userFuelType(env);
      const { list } = await fuelStationsNear(env, nr.lat, nr.lon);
      const near = list.map(s => ({ ...s, km: distKm(nr.lat, nr.lon, s.lat, s.lon) })).filter(s => s.km < 0.35 && s['p' + type]).sort((a, b) => a.km - b.km)[0];
      if (near) {
        const pct = discFor(await fuelDiscounts(env), near.name);
        const price = round(near['p' + type] * (1 - pct / 100), 3);
        const total = round(price * nr.litres, 2);
        if (pct) stmts.push(env.DB.prepare('UPDATE refuels SET disc = ? WHERE ts = ?').bind(pct, nr.ts));
        stmts.push(env.DB.prepare('UPDATE refuels SET price_total = ?, station = ?, price_auto = 1, fuel = COALESCE(fuel, ?) WHERE ts = ? AND price_total IS NULL').bind(total, near.name, String(type), nr.ts));
        const n = notes.find(x => x.tag === 'refuel');
        if (n) n.body = `${near.name}: unos ${fmt(nr.litres, 1)} L a ${fmt(price, 3)} €/L ≈ ${fmt(total, 2)} €. Toca para corregirlo.`;
      }
    } catch (e) { console.error('precio auto', e); }
  }
  // Repostaje inteligente: al bajar del 20 % (una vez por depósito), con el precio de tu gasolinera
  if (car.fuel_pct != null) {
    if (car.fuel_pct >= 40) st.fuelWarned = false;
    else if (car.fuel_pct < 20 && !st.fuelWarned) {
      st.fuelWarned = true;
      let body = `Te quedan unos ${car.range_km ?? '—'} km (${Math.round(car.fuel_pct)} %).`;
      try {
        const type = await userFuelType(env);
        const fav = await favStation(env, type, car.location && car.location.lat, car.location && car.location.lon);
        if (fav && !fav.missing && fav.price) body += ` ${fav.name} ${titleCase(fav.town)} hoy a ${fmt(fav.price, 3)} €/L${fav.km != null ? ` (a ${fmt(fav.km, 1)} km)` : ''}: lleno por unos ${fmt(fav.price * TANK_L * (1 - car.fuel_pct / 100), 0)} €.`;
        const adv = await refuelAdvice(env);
        if (adv && adv.short) body += ' ' + adv.short;
      } catch (e) { /* sin precio */ }
      notes.push({ title: '⛽ Toca repostar', body, url: '#datos', tag: 'fuel_low' });
    }
  }
  if (st.coldTyres) {
    const ct = st.coldTyres; delete st.coldTyres;
    const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'cold_tyres'").first();
    const day = new Date(ct.ts + tzOff(ct.ts)).toISOString().slice(0, 10);
    const hist = (row ? JSON.parse(row.v) : []).filter(h => h.d !== day);
    hist.push({ d: day, ts: ct.ts, fl: ct.fl, fr: ct.fr, rl: ct.rl, rr: ct.rr, src: 'arranque' });
    while (hist.length > 30) hist.shift();
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('cold_tyres', ?)").bind(JSON.stringify(hist)));
  }
  stmts.push(stateStmt(env.DB, st));
  await env.DB.batch(stmts);
  if (nr && nr.pump) {
    try { await applyPump(env, nr.ts, nr.pump); await env.DB.prepare("DELETE FROM kv WHERE k = 'pending_pump'").run(); }
    catch (e) { console.error('foto surtidor', e); }
  }
  for (const n of notes) {
    // Aviso nuevo del coche: se le añade qué hacer, escrito por la IA (se guarda para la próxima vez)
    if (n.explain) { try { const x = await explainAlert(env, { text: n.body }); if (x && x.short) n.body += ' — ' + x.short; } catch (e) {} delete n.explain; }
    await sendPushAll(env, n);
  }
}

function titleCase(t) { return String(t || '').toLowerCase().replace(/(^|[\s-])\p{L}/gu, m => m.toUpperCase()); }

// Revisión diaria a las 9:00: mantenimiento y batería.
async function daily(env, when) {
  const local = new Date(when + tzOff(when));
  if (local.getUTCHours() !== 9) return;
  const day = local.toISOString().slice(0, 10);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'daily'").first();
  if (row && row.v === day) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('daily', ?)").bind(day).run();
  try { for (const a of await anomalies(env)) await sendPushAll(env, a); } catch (e) { console.error('cosas raras', e); }

  try {
    const { items } = await listMaint(env);
    const due = items.filter(i => i.status === 'vencido' || i.status === 'pronto');
    if (due.length) {
      await sendPushAll(env, {
        title: 'Mantenimiento', url: '#taller', tag: 'maint',
        body: due.map(i => `${i.name}: ${i.summary}`).join(' · ')
      });
    }
  } catch (e) { console.error('mantenimiento', e); }
  if (local.getUTCDate() === 1) {
    try {
      const prev = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
      const ms = await monthSummary(env, prev);
      if (ms.trips) await sendPushAll(env, { title: '📊 Resumen de ' + ms.label, body: ms.text, url: '#viajes', tag: 'month' });
    } catch (e) { console.error('mensual', e); }
    if (local.getUTCMonth() === 0) {
      try {
        const ys = await yearSummary(env, String(local.getUTCFullYear() - 1));
        if (ys.km) await sendPushAll(env, { title: `🏁 Tu ${ys.year} con el coche`, body: ys.text, url: '#datos', tag: 'year' });
      } catch (e) { console.error('anual', e); }
    }
  }
  // Fechas (ITV, seguro, impuesto): a 30, 7 y 1 días y el mismo día
  try {
    const { items: dl } = await listDeadlines(env);
    const hits = dl.filter(d => d.days != null && [30, 7, 1, 0].includes(d.days));
    if (hits.length) await sendPushAll(env, { title: 'Fechas del coche', url: '#taller', tag: 'deadline',
      body: hits.map(d => `${d.name}: ${d.days === 0 ? 'vence hoy' : d.days === 1 ? 'vence mañana' : 'vence en ' + d.days + ' días'}`).join(' · ') });
  } catch (e) { console.error('fechas', e); }
  // Coche parado varios días con la batería baja
  const st = await loadState(env);
  const last = await env.DB.prepare('SELECT battery_v AS battery FROM snapshots ORDER BY ts DESC LIMIT 1').first();
  if (st.parked && !st.trip && Date.now() - st.parked.ts > 3 * 86400e3 && last && last.battery != null && last.battery < 12.3) {
    await sendPushAll(env, { title: 'Batería baja', body: `Lleva ${Math.floor((Date.now() - st.parked.ts) / 86400e3)} días parado y la batería está a ${fmt(last.battery, 2)} V. Arráncalo y da una vuelta de 20 min.`, url: '#estado', tag: 'batt_idle' });
  }
  try { await favPriceDaily(env); } catch (e) { console.error('precio habitual', e); }
  try { await learnPlaceRadii(env); } catch (e) { console.error('radios', e); }
  try { await slowPuncture(env, day); } catch (e) { console.error('pinchazo', e); }
  try { await shortTripsBattery(env, day); } catch (e) { console.error('trayectos cortos', e); }
  try { await calibrateGears(env); } catch (e) { console.error('marchas', e); }
  try { await pruneOld(env); } catch (e) { console.error('limpieza', e); }
  const b = await getBattery(env, 14);
  if (b.status === 'bajando') {
    await sendPushAll(env, { title: 'Batería de 12 V', body: `Va bajando unos ${fmt(Math.abs(b.slope), 2)} V al día. Conviene revisarla.`, url: '#datos', tag: 'batt_trend' });
  }
}

// ---------- Base de datos ----------

let ready = false, SRC = null;
function src(env) { return SRC || env.SOURCE || 'mock'; }
async function prepare(env) {
  const db = env.DB;
  const [, srcRow, ccRes] = await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare("SELECT v FROM kv WHERE k = 'source'"),
    db.prepare("SELECT v FROM kv WHERE k = 'custom_circuits'")
  ]);
  const ccRow = ccRes;
  try { CUSTOM_CIRCUITS = JSON.parse((ccRow && ccRow.results[0] && ccRow.results[0].v) || '[]'); } catch (e) { CUSTOM_CIRCUITS = []; }
  try { const fm = await db.prepare("SELECT v FROM kv WHERE k = 'fuel_model'").first(); const o = fm ? JSON.parse(fm.v) : null; FM = o && o.applied ? o.m : null; } catch (e) { FM = null; }
  try { const cc = await db.prepare("SELECT v FROM kv WHERE k = 'car_cfg'").first(); if (cc) { const o = JSON.parse(cc.v); if (o.tank_l > 20 && o.tank_l < 150) TANK_L = o.tank_l; CAR_MODEL = o.model || ''; CAR_LABEL = o.name || o.model || 'Tu coche'; CAR_HP = o.hp || 0; CAR_NM = o.nm || 0; CAR_KG = o.kg || 0; } } catch (e) {}
  // Marchas: el Fiesta ST trae sus relaciones de serie; cualquier otro coche las aprende de sus propios datos
  if (!isFiesta()) { GEAR_KMH_PER_1000 = []; GEAR_FIRST = 1; }
  try { const g = await db.prepare("SELECT v FROM kv WHERE k = 'gear_ratios'").first(); if (g) { const a = JSON.parse(g.v);
    if (Array.isArray(a) && a.length === 6 && isFiesta()) GEAR_KMH_PER_1000 = a;
    else if (a && Array.isArray(a.r) && a.r.length >= 4) { GEAR_KMH_PER_1000 = a.r; GEAR_FIRST = a.first || 1; } } } catch (e) {}
  const s = (srcRow.results && srcRow.results[0] && srcRow.results[0].v) || env.SOURCE || 'mock';
  if (ready && s === SRC) return;
  SRC = s;
  const ver = await db.prepare("SELECT v FROM kv WHERE k = 'schema'").first();
  if (!ver || ver.v !== SCHEMA) {
    // Versión anterior solo con datos de prueba: se recrea.
    await db.batch([
      db.prepare('DROP TABLE IF EXISTS snapshots'),
      db.prepare('DROP TABLE IF EXISTS refuels'),
      db.prepare('DROP TABLE IF EXISTS trips'),
      db.prepare("DELETE FROM kv WHERE k IN ('demo', 'state', 'live_cache')")
    ]);
  }
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS snapshots (ts INTEGER PRIMARY KEY, odometer REAL, fuel_pct REAL, battery_v REAL, data TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS refuels (ts INTEGER PRIMARY KEY, odometer REAL, fuel_before REAL, fuel_after REAL, litres REAL, price_total REAL, station TEXT, price_auto INTEGER)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS trips (id INTEGER PRIMARY KEY AUTOINCREMENT, start_ts INTEGER, end_ts INTEGER,
      start_odo REAL, end_odo REAL, km REAL, duration_s INTEGER, avg_speed INTEGER, max_speed INTEGER, max_rpm INTEGER,
      max_oil INTEGER, avg_throttle INTEGER, rpm_high_pct INTEGER, fuel_used_l REAL,
      start_lat REAL, start_lon REAL, end_lat REAL, end_lon REAL, points TEXT)`),
    db.prepare('CREATE INDEX IF NOT EXISTS trips_start ON trips (start_ts)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS maintenance (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      interval_km INTEGER, interval_months INTEGER, last_km REAL, last_date TEXT, notes TEXT)`),
    db.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT, created INTEGER)'),
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('schema', ?)").bind(SCHEMA)
  ]);
  try { await db.prepare('ALTER TABLE trips ADD COLUMN track INTEGER DEFAULT 0').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE trips ADD COLUMN circuit TEXT').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE refuels ADD COLUMN price_l REAL').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE refuels ADD COLUMN photo INTEGER').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE refuels ADD COLUMN fuel TEXT').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE trips ADD COLUMN elev TEXT').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE trips ADD COLUMN path TEXT').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE trips ADD COLUMN ghost INTEGER DEFAULT 0').run(); } catch (e) { /* ya existe */ }
  try { await db.prepare('ALTER TABLE refuels ADD COLUMN disc REAL').run(); } catch (e) { /* ya existe */ }
  await db.prepare('CREATE TABLE IF NOT EXISTS geo (k TEXT PRIMARY KEY, name TEXT, at INTEGER)').run();
  const mc = await db.prepare('SELECT COUNT(*) AS n FROM maintenance').first();
  if (!mc.n) {
    await db.batch(DEFAULT_MAINT.map(([n, km, mo]) =>
      db.prepare('INSERT INTO maintenance (name, interval_km, interval_months) VALUES (?, ?, ?)').bind(n, km, mo)));
  }
  const demo = await db.prepare("SELECT v FROM kv WHERE k = 'demo'").first();
  if (src(env) === 'ford' && demo) {
    // Al pasar a datos reales se borran los de prueba (el mantenimiento se conserva).
    await db.batch([
      db.prepare('DELETE FROM snapshots'),
      db.prepare('DELETE FROM refuels'),
      db.prepare('DELETE FROM trips'),
      db.prepare("DELETE FROM kv WHERE k IN ('demo', 'state', 'live_cache', 'parking')")
    ]);
  } else if (src(env) !== 'ford' && !demo) {
    await backfillMock(env);
  }
  ready = true;
}

async function backfillMock(env) {
  // 30 días simulados: cada minuto en marcha, cada 5 min aparcado.
  const db = env.DB;
  const st = newState();
  const all = [];
  const now = Date.now();
  let ts = now - 30 * 86400e3;
  while (ts < now) {
    const c = mockCar(ts);
    all.push(...processCar(db, st, c, { gapParked: 1800, gapDriving: 300 }).stmts);
    ts += c.ignition !== 'off' ? 60e3 : 300e3;
  }
  delete st.newRefuel;
  if (st.parked) all.push(db.prepare("INSERT OR REPLACE INTO kv VALUES ('parking', ?)").bind(JSON.stringify({ ...st.parked, note: null, timer_at: null })));
  all.push(stateStmt(db, st));
  all.push(db.prepare("INSERT OR REPLACE INTO kv VALUES ('demo', '1')"));
  for (let i = 0; i < all.length; i += 250) await db.batch(all.slice(i, i + 250));
}

// ---------- Endpoints ----------

async function getLive(env, ctx) {
  if (src(env) === 'ford') {
    const cached = await env.DB.prepare("SELECT v FROM kv WHERE k = 'live_cache'").first();
    if (cached) {
      const c = JSON.parse(cached.v);
      if (Date.now() - c.ts < LIVE_MIN_INTERVAL_S * 1000) return c;
    }
  }
  const car = await readCar(env);
  if (src(env) === 'ford') {
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('live_cache', ?)").bind(JSON.stringify(car)).run();
  }
  await ingest(env, car);
  return car;
}

async function getHistory(env, days) {
  const from = Date.now() - days * 86400e3;
  const { results } = await env.DB.prepare(
    'SELECT ts, odometer, fuel_pct, battery_v FROM snapshots WHERE ts >= ? ORDER BY ts'
  ).bind(from).all();
  const step = Math.max(1, Math.ceil(results.length / 400));
  return { days, points: results.filter((_, i) => i % step === 0 || i === results.length - 1) };
}

async function getBattery(env, days) {
  const from = Date.now() - days * 86400e3;
  const { results } = await env.DB.prepare(
    `SELECT date((ts + 3600000) / 1000, 'unixepoch') AS d, MIN(battery_v) AS min, MAX(battery_v) AS max
     FROM snapshots WHERE ts >= ? AND json_extract(data, '$.ignition') = 'off' GROUP BY d ORDER BY d`
  ).bind(from).all();
  const last7 = results.slice(-7);
  let slope = 0;
  if (last7.length >= 3) {
    const n = last7.length, xs = last7.map((_, i) => i), ys = last7.map(r => r.min);
    const mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
    const num = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0);
    const den = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
    slope = den ? num / den : 0;
  }
  const lastMin = results.length ? results[results.length - 1].min : null;
  const status = lastMin == null ? 'sin datos' : lastMin < BATT_MIN ? 'baja' : slope < -0.03 ? 'bajando' : 'estable';
  return { days: results, slope: round(slope, 3), status };
}

async function fuelFactor(env) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
  const f = r ? Number(r.v) : 1;
  return f > 0.7 && f < 1.3 ? f : 1;
}

// Precios de la zona el día que repostas (10 km a la redonda): para saber si pagaste barato
async function refuelZone(env, ts, lat, lon) {
  const type = await userFuelType(env);
  const { list } = await fuelStationsNear(env, lat, lon);
  const near = list.map(s => ({ ...s, km: distKm(lat, lon, s.lat, s.lon), p: s['p' + type] })).filter(s => s.p && s.km <= 10);
  if (near.length < 3) return null;
  const min = near.reduce((a, b) => b.p < a.p ? b : a);
  const z = { type, n: near.length, avg: round(near.reduce((a, b) => a + b.p, 0) / near.length, 3), min: min.p, min_name: titleCase(min.name || '') };
  await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('rzone_' + ts, JSON.stringify(z)).run();
  return z;
}
async function getRefuels(env) {
  const { results } = await env.DB.prepare('SELECT * FROM refuels ORDER BY ts').all();
  const ff = await fuelFactor(env);
  const zones = {};
  try { const { results: zr } = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'rzone_%'").all(); for (const z of zr) zones[z.k] = JSON.parse(z.v); } catch (e) {}
  let totalUsed = 0, totalKm = 0;
  const list = results.map((r, i) => {
    const p = results[i - 1];
    let km = null, l100 = null;
    if (p) {
      km = round(r.odometer - p.odometer, 1);
      // Lleno a lleno (los dos al 97 % o más): los litros que entran son exactamente lo gastado. Si no, el aforador corregido.
      const full = p.fuel_after >= 97 && r.fuel_after >= 97 && r.litres > 0;
      const used = full ? r.litres : ((p.fuel_after - r.fuel_before) / 100) * TANK_L * ff;
      r.full_to_full = full;
      if (km > 20 && r.fuel_before != null && p.fuel_after != null) { l100 = round((used / km) * 100, 1); totalUsed += used; totalKm += km; }
    }
    const price_l = r.price_total && r.litres ? round(r.price_total / r.litres, 3) : r.price_l ?? null;
    const zone = zones['rzone_' + r.ts] || null;
    const saved = zone && price_l && r.litres ? round((zone.avg - price_l) * r.litres, 2) : null;
    return { ...r, km, l100, price_l, zone, saved };
  }).reverse();
  const yStart = Date.UTC(new Date().getUTCFullYear(), 0, 1);
  const sv = list.filter(r => r.saved != null && r.ts >= yStart);
  const savings = sv.length ? { year_eur: round(sv.reduce((a, r) => a + r.saved, 0), 2), refuels: sv.length } : null;
  // Depósito actual: lo más fiable para el consumo (muchos km, sin el error del aforador en trayectos cortos)
  let tank = null;
  const last = results[results.length - 1];
  const now = await env.DB.prepare('SELECT odometer, fuel_pct FROM snapshots WHERE odometer IS NOT NULL AND fuel_pct IS NOT NULL ORDER BY ts DESC LIMIT 1').first();
  if (last && now && last.fuel_after != null) {
    const km = round(now.odometer - last.odometer, 0);
    const used = Math.max(0, (last.fuel_after - now.fuel_pct) / 100 * TANK_L * ff);
    const left = Math.max(0, TANK_L - (100 - now.fuel_pct) / 100 * TANK_L * ff);
    const l100 = km >= 50 ? round(used / km * 100, 1) : null;
    tank = { since: last.ts, km, used_l: round(used, 1), l100, left_l: round(left, 1), range_km: l100 ? Math.round(left / l100 * 100) : null };
  }
  // Último depósito cerrado (para enseñarlo mientras el actual aún tiene pocos km)
  const lastClosed = list.find(r => r.l100 != null);
  const prev_tank0 = lastClosed ? { km: lastClosed.km, l100: lastClosed.l100, litres: lastClosed.litres, full: !!lastClosed.full_to_full,
    eur_km: lastClosed.price_total && lastClosed.km ? round(lastClosed.price_total / lastClosed.km, 3) : null } : null;
  const prev_tank = prev_tank0;
  // Recién repostado: la autonomía se calcula con el consumo del depósito anterior
  if (tank && tank.range_km == null && prev_tank && prev_tank.l100) { tank.range_km = Math.round(tank.left_l / prev_tank.l100 * 100); tank.range_from_prev = true; }
  // Autonomía del coche frente a la real: lo que decía el ordenador al llenar y lo que de verdad da un depósito con tu consumo
  if (tank) {
    try {
      const cur = await env.DB.prepare("SELECT json_extract(data, '$.range_km') r FROM snapshots WHERE json_extract(data, '$.range_km') IS NOT NULL ORDER BY ts DESC LIMIT 1").first();
      const atFill = await env.DB.prepare("SELECT json_extract(data, '$.range_km') r FROM snapshots WHERE ts >= ? AND fuel_pct >= 99 AND json_extract(data, '$.range_km') IS NOT NULL ORDER BY ts LIMIT 1").bind(last.ts).first();
      const ref = prev_tank && prev_tank.full && prev_tank.l100 ? prev_tank.l100 : tank.l100;
      tank.car_range_km = cur ? Math.round(cur.r) : null;
      tank.car_range_full = atFill ? Math.round(atFill.r) : null;
      tank.real_range_full = ref ? Math.round(TANK_L / ref * 100) : null;
    } catch (e) {}
  }
  // La 98 frente a la 95: diferencia actual entre las dos en las gasolineras de tu zona
  let spread98 = null;
  try {
    const fc = await env.DB.prepare("SELECT v FROM kv WHERE k LIKE 'fuel_cache_%' LIMIT 1").first();
    const d = fc ? JSON.parse(fc.v).list.filter(x => x.p95 && x.p98).map(x => x.p98 - x.p95).filter(x => x > 0 && x < 0.5).sort((a, b) => a - b) : [];
    if (d.length) spread98 = round(d[Math.floor(d.length / 2)], 3);
  } catch (e) {}
  const y0 = new Date(new Date().getFullYear(), 0, 1).getTime();
  let extra98_year = 0, l98_year = 0;
  for (const x of list) {
    if (x.fuel === '98' && x.litres && spread98) {
      x.extra98 = round(x.litres * spread98, 2);
      if (x.ts >= y0) { extra98_year += x.extra98; l98_year += x.litres; }
    }
  }
  // En qué se va la gasolina (últimos 60 días, sin circuito): cortos con el motor frío, ciudad y carretera
  let split = null;
  try {
    const since = Date.now() - 60 * 864e5;
    const { results: tr } = await env.DB.prepare('SELECT km, avg_speed, fuel_used_l, start_ts FROM trips WHERE start_ts >= ? AND COALESCE(track, 0) = 0 AND fuel_used_l > 0').bind(since).all();
    if (tr.length >= 5) {
      const price = await priceFinder(env);
      const cats = { cortos: { label: 'Cortos (menos de 8 km)', km: 0, l: 0, eur: 0, n: 0 }, ciudad: { label: 'Ciudad', km: 0, l: 0, eur: 0, n: 0 }, carretera: { label: 'Carretera y autovía', km: 0, l: 0, eur: 0, n: 0 } };
      for (const t of tr) {
        const c = cats[t.km < 8 ? 'cortos' : (t.avg_speed || 0) < 45 ? 'ciudad' : 'carretera'];
        c.km += t.km; c.l += t.fuel_used_l; c.eur += t.fuel_used_l * price(t.start_ts); c.n++;
      }
      const days = Math.max(7, (Date.now() - Math.min(...tr.map(t => t.start_ts))) / 864e5);
      split = Object.entries(cats).filter(([, c]) => c.n).map(([k, c]) => ({ k, label: c.label, n: c.n, km: Math.round(c.km), l100: c.km ? round(c.l / c.km * 100, 1) : null,
        eur_month: round(c.eur / days * 30, 2), eur_km: c.km ? round(c.eur / c.km * 100, 1) : null }));
    }
  } catch (e) { console.error('split', e); }
  return { refuels: list, savings, avg_l100: totalKm ? round((totalUsed / totalKm) * 100, 1) : null, tank_l: TANK_L, tank, prev_tank,
    spread98, extra98_year: round(extra98_year, 2), l98_year: round(l98_year, 1), split };
}

// Calibra el aforador: litros reales del repostaje frente a lo que marcó el depósito desde el anterior lleno
async function calibrateFuel(env, ts, litres) {
  const prev = await env.DB.prepare('SELECT ts, fuel_after FROM refuels WHERE ts < ? ORDER BY ts DESC LIMIT 1').bind(ts).first();
  const cur = await env.DB.prepare('SELECT fuel_before, fuel_after FROM refuels WHERE ts = ?').bind(ts).first();
  if (!prev || !cur || cur.fuel_before == null || cur.fuel_after < 95 || prev.fuel_after < 95) return null;
  const gauge = ((prev.fuel_after - cur.fuel_before) / 100) * TANK_L;
  if (gauge < 10) return null;
  const f = Math.min(1.25, Math.max(0.75, litres / gauge));
  const old = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
  const nf = old ? round(Number(old.v) * 0.5 + f * 0.5, 3) : round(f, 3);
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fuel_factor', ?)").bind(String(nf)).run();
  return nf;
}

// Descuentos fijos en gasolineras (p. ej. Shell −4 % con Lidl Plus): se restan solos del precio del surtidor
async function fuelDiscounts(env) { return (await kvJson(env, 'fuel_discounts')) || []; }
async function saveFuelDiscounts(env, b) {
  const list = (Array.isArray(b.list) ? b.list : []).map(d => ({ match: String(d.match || '').trim().slice(0, 30), pct: Number(String(d.pct || '').replace(',', '.')), label: String(d.label || '').trim().slice(0, 30) || null }))
    .filter(d => d.match && d.pct > 0 && d.pct < 50).slice(0, 10);
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fuel_discounts', ?)").bind(JSON.stringify(list)).run();
  return list;
}
function discFor(list, station) { const s = String(station || '').toLowerCase(); const d = list.find(x => s.includes(x.match.toLowerCase())); return d ? d.pct : 0; }

async function updateRefuel(env, ts, body) {
  if (body.litres != null && body.litres !== '') {
    const l = Number(String(body.litres).replace(',', '.'));
    if (!(l > 1 && l <= TANK_L + 2)) throw httpError('Los litros no son válidos', 400);
    await env.DB.prepare('UPDATE refuels SET litres = ? WHERE ts = ?').bind(l, ts).run();
    await calibrateFuel(env, ts, l);
    try { await reconcileTank(env, ts); } catch (e) { console.error('reconcile', e); }
  }
  let price = body.price_total === null || body.price_total === '' ? null : Number(body.price_total);
  if (price !== null && !(price > 0 && price < 1000)) throw httpError('El precio no es válido', 400);
  const station = body.station ? String(body.station).slice(0, 80) : null;
  // El precio que llega es el del surtidor; si esa gasolinera tiene descuento, se guarda lo que pagaste de verdad
  const pct = body.discount_pct != null && body.discount_pct !== '' ? Math.max(0, Math.min(50, Number(body.discount_pct) || 0)) : discFor(await fuelDiscounts(env), station);
  const f = 1 - pct / 100;
  if (price !== null) price = round(price * f, 2);
  await env.DB.prepare('UPDATE refuels SET disc = ? WHERE ts = ?').bind(pct || null, ts).run();
  if (body.price_l != null && body.price_l !== '') {
    const pl = Number(String(body.price_l).replace(',', '.'));
    if (pl > 0.5 && pl < 4) await env.DB.prepare('UPDATE refuels SET price_l = ? WHERE ts = ?').bind(round(pl * f, 3), ts).run();
  } else if (price !== null) await env.DB.prepare('UPDATE refuels SET price_l = NULL WHERE ts = ?').bind(ts).run();
  if (body.fuel === '95' || body.fuel === '98') await env.DB.prepare('UPDATE refuels SET fuel = ? WHERE ts = ?').bind(body.fuel, ts).run();
  const r = await env.DB.prepare('UPDATE refuels SET price_total = ?, station = ?, price_auto = 0 WHERE ts = ?').bind(price, station, ts).run();
  if (!r.meta.changes) throw httpError('Repostaje no encontrado', 404);
  return { ok: true };
}

// ---------- Foto del surtidor: la IA lee litros, €/L y total ----------
const PUMP_PROMPT = 'Esta foto es la pantalla de un surtidor de gasolina en España. Lee los tres números: importe total en euros, litros y precio por litro. ' +
  'Responde SOLO con JSON así: {"total": 58.18, "litres": 41.0, "price_l": 1.419}. Usa punto decimal. Si no ves un número, pon null.';

// Tique o factura (taller, ITV, seguro, neumáticos…): la IA saca importe, fecha, tipo y concepto
async function readTicket(env, body) {
  const img = String(body.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 4e6) throw httpError('La foto no es válida', 400);
  if (!env.AI) throw httpError('El lector de fotos no está activo', 503);
  const prompt = 'Es la foto de un tique, factura o recibo relacionado con un coche en España. Devuelve SOLO un JSON así: ' +
    '{"total": importe total a pagar con IVA en euros (número), "date": "AAAA-MM-DD" (fecha del documento), "cat": una de ' + JSON.stringify(EXPENSE_CATS) +
    ', "desc": concepto corto en español de 2 a 6 palabras (por ejemplo "Cambio de aceite y filtro", "ITV", "Seguro anual", "2 neumáticos delanteros"), "shop": nombre del negocio}. ' +
    'Si algo no se ve, pon null. Usa punto decimal.';
  let txt = null;
  for (const model of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it']) {
    try {
      const out = await env.AI.run(model, { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: img } }] }], max_tokens: 300, temperature: 0 });
      const r = out?.response ?? out?.choices?.[0]?.message?.content ?? out;
      txt = typeof r === 'string' ? r : JSON.stringify(r);
      if (/\{/.test(txt)) break;
    } catch (e) { console.error('ai ' + model, e); }
  }
  if (!txt) throw httpError('No he podido leer la foto, prueba otra vez', 502);
  const m = txt.match(/\{[\s\S]*\}/);
  let v = {};
  try { v = JSON.parse(m ? m[0] : '{}'); } catch (e) {}
  const total = Number(String(v.total ?? '').replace(',', '.'));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(v.date || '')) && Math.abs(Date.parse(v.date) - Date.now()) < 400 * 864e5 ? v.date : null;
  const cat = EXPENSE_CATS.find(c => c.toLowerCase() === String(v.cat || '').toLowerCase()) || null;
  const desc = String(v.desc || '').trim().slice(0, 60) || null, shop = String(v.shop || '').trim().slice(0, 40) || null;
  return { total: total > 0 && total < 20000 ? round(total, 2) : null, date, cat, desc: desc && shop && !desc.includes(shop) ? `${desc} · ${titleCase(shop)}` : desc };
}

async function readPump(env, body) {
  const img = String(body.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 4e6) throw httpError('La foto no es válida', 400);
  if (!env.AI) throw httpError('El lector de fotos no está activo', 503);
  let txt = null;
  for (const model of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it']) {
    try {
      const out = await env.AI.run(model, {
        messages: [{ role: 'user', content: [{ type: 'text', text: PUMP_PROMPT }, { type: 'image_url', image_url: { url: img } }] }],
        max_tokens: 300, temperature: 0
      });
      const r = out?.response ?? out?.choices?.[0]?.message?.content ?? out;
      txt = typeof r === 'string' ? r : JSON.stringify(r);
      if (/\d/.test(txt)) break;
    } catch (e) { console.error('ai ' + model, e); }
  }
  if (!txt) throw httpError('No he podido leer la foto, prueba otra vez', 502);
  const m = txt.match(/\{[^{}]*\}/);
  let v = {};
  try { v = JSON.parse(m ? m[0] : '{}'); } catch (e) {}
  const n = x => { const k = Number(String(x ?? '').replace(',', '.')); return k > 0 ? k : null; };
  let total = n(v.total), litres = n(v.litres), price_l = n(v.price_l);
  // Completa el que falte y corrige si uno no cuadra con los otros dos
  if (!total && litres && price_l) total = round(litres * price_l, 2);
  if (!litres && total && price_l) litres = round(total / price_l, 2);
  if (!price_l && total && litres) price_l = round(total / litres, 3);
  if (price_l && (price_l < 0.8 || price_l > 3)) price_l = total && litres ? round(total / litres, 3) : null;
  if (litres && litres > TANK_L + 2) litres = null;
  const ok = total && litres && price_l && Math.abs(litres * price_l - total) <= Math.max(0.15, total * 0.01);
  return { total, litres, price_l, ok: !!ok };
}

async function applyPump(env, ts, v) {
  if (v.photo && env.BACKUPS) {
    await env.BACKUPS.put('foto-' + ts, v.photo, { expirationTtl: 400 * 86400 });
    if (v.photoKey) await env.BACKUPS.delete(v.photoKey);
  } else if (v.photoKey && env.BACKUPS) {
    const ph = await env.BACKUPS.get(v.photoKey);
    if (ph) { await env.BACKUPS.put('foto-' + ts, ph, { expirationTtl: 400 * 86400 }); await env.BACKUPS.delete(v.photoKey); }
  }
  const hasPhoto = !!(v.photo || v.photoKey);
  const cur = await env.DB.prepare('SELECT station FROM refuels WHERE ts = ?').bind(ts).first();
  await updateRefuel(env, ts, { litres: v.litres, price_total: v.total, price_l: v.price_l, fuel: v.fuel, station: v.station || await stationAt(env, ts) || (cur && cur.station) });
  if (hasPhoto) await env.DB.prepare('UPDATE refuels SET photo = 1 WHERE ts = ?').bind(ts).run();
}

// Guarda lo leído: en el repostaje indicado, en el último si es de hace menos de 12 h, o pendiente hasta que el coche lo detecte
async function savePump(env, body) {
  const v = { litres: Number(body.litres), total: Number(body.total), price_l: Number(body.price_l), station: body.station || null, fuel: body.fuel === '98' || body.fuel === '95' ? body.fuel : null };
  if (!(v.litres > 1 && v.litres <= TANK_L + 2) || !(v.total > 0 && v.total < 300) || !(v.price_l > 0.5 && v.price_l < 4)) throw httpError('Revisa los números', 400);
  const photo = /^data:image\/jpeg;base64,/.test(String(body.image || '')) && body.image.length < 4e6 ? body.image : null;
  let ts = Number(body.ts) || null;
  if (!ts) {
    const last = await env.DB.prepare('SELECT ts FROM refuels ORDER BY ts DESC LIMIT 1').first();
    if (last && Date.now() - last.ts < 12 * 3600e3) ts = last.ts;
  }
  if (ts) { await applyPump(env, ts, { ...v, photo }); return { ok: true, ts }; }
  const now = Date.now();
  let photoKey = null;
  if (photo && env.BACKUPS) { photoKey = 'foto-pend-' + now; await env.BACKUPS.put(photoKey, photo, { expirationTtl: 3 * 86400 }); }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('pending_pump', ?)").bind(JSON.stringify({ ...v, ts: now, photoKey })).run();
  return { ok: true, pending: true };
}

// Nombre de la gasolinera según dónde estaba el coche al repostar (la favorita solo si estabas en ella)
async function stationAt(env, ts) {
  const { results } = await env.DB.prepare('SELECT data FROM snapshots WHERE ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) LIMIT 6').bind(ts - 1800e3, ts + 1800e3, ts).all();
  let loc = null;
  for (const r of results) { try { const d = JSON.parse(r.data); if (d.location && d.location.lat != null) { loc = d.location; break; } } catch (e) {} }
  if (!loc) return favName(env);
  try {
    const fr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_station'").first();
    const f = fr ? JSON.parse(fr.v) : null;
    if (f && f.lat != null && distKm(loc.lat, loc.lon, f.lat, f.lon) < 0.4) return favName(env);
  } catch (e) {}
  return (await geoName(env, loc.lat, loc.lon).catch(() => null)) || favName(env);
}

// Al cerrar un depósito lleno-a-lleno se reparten los litros REALES entre sus trayectos.
// El aforador da saltos (cuestas, tramo de arriba no lineal), así que su lectura solo sirve de peso,
// acotada entre el 60 % y el 160 % del consumo medio del depósito. Repetirlo da el mismo resultado.
// Cuánto "pesa" cada trayecto al repartir los litros. En los cortos el aforador no sirve: la cuesta del sitio donde
// aparcas mueve la gasolina del depósito y un trayecto de 9 km puede salir a 3 o a 13 l/100 según dónde dejes el coche.
// Por eso los de menos de 40 km se estiman con un modelo (velocidad media, arranque en frío y cuestas) y solo los
// largos y los de circuito usan lo que marcó el aforador.
// Km "equivalentes" de un trayecto corto: la ciudad lenta gasta más, la carretera tranquila menos, arrancar en frío
// suma y subir cuestas también. Los valores salen de tus depósitos (learnFuelModel); si aún no hay datos, los de serie.
const FM_DEF = { cold: 1.5, slow: 1.35, mid: 1.12, fast: 1.15 };
function kmEquiv(t, prevEnd, m) {
  const v = t.avg_speed || 40;
  const f = v < 25 ? m.slow : v < 45 ? m.mid : v < 80 ? 0.95 : v < 110 ? 1.0 : m.fast;
  let kmEq = t.km * f;
  if (!prevEnd || t.start_ts - prevEnd > 2 * 3600e3) kmEq += m.cold;
  try { const e = t.elev ? JSON.parse(t.elev) : null; if (e && !e.none) kmEq += (e.up - 0.5 * e.down) / 100 * 1.5; } catch (e) {}
  return Math.max(t.km * 0.4, kmEq);
}
// Tras muchas horas parado, el coche a veces manda al arrancar la posición vieja (de donde estuvo antes): si para llegar
// al punto siguiente habría que ir a una velocidad imposible, esa primera posición no vale
function dropStaleStart(pts) {
  // Se mira en los primeros puntos (la posición vieja puede repetirse un par de lecturas) el primer salto imposible
  for (let i = 0; i < Math.min(5, pts.length - 2); i++) {
    const a = pts[i], b = pts[i + 1], h = Math.max(1, (b[3] - a[3]) / 1000) / 3600;
    const d = distKm(a[0], a[1], b[0], b[1]), v = Math.max(a[2] || 0, b[2] || 0, 30) + 30;
    if (d > v * h * 1.5 + 1) return pts.slice(i + 1);
  }
  return pts;
}
async function kvJson(env, k) { const r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first(); try { return r ? JSON.parse(r.v) : null; } catch (e) { return null; } }
// Aprende los km equivalentes con los depósitos de lleno a lleno: busca los valores con los que todos los depósitos
// dan el mismo consumo de base. Solo se aplica si mejora claramente (con pocos depósitos se queda en los de serie).
async function learnFuelModel(env) {
  const { results: rf } = await env.DB.prepare('SELECT * FROM refuels WHERE fuel_after >= 97 ORDER BY ts').all();
  const wins = [];
  for (let i = 1; i < rf.length; i++) {
    const p = rf[i - 1], r = rf[i];
    if (!(r.litres > 1) || !(r.odometer > p.odometer)) continue;
    const { results: tr } = await env.DB.prepare('SELECT id, km, start_ts, end_ts, avg_speed, elev, track FROM trips WHERE start_odo >= ? AND end_odo <= ? AND km > 0 ORDER BY start_ts').bind(p.odometer, r.odometer).all();
    const kmSum = tr.reduce((a, t) => a + t.km, 0);
    if (!tr.length || kmSum < (r.odometer - p.odometer) * 0.85 || tr.some(t => t.track)) continue;
    wins.push({ L: r.litres, km: kmSum, tr, to: r.ts });
  }
  const out = { at: Date.now(), windows: wins.length, applied: false, m: null };
  if (wins.length >= 3) {
    const ids = wins.flatMap(w => w.tr.map(t => t.id));
    const { results: pe } = await env.DB.prepare('SELECT id, (SELECT MAX(end_ts) FROM trips t2 WHERE t2.end_ts <= trips.start_ts) pe FROM trips WHERE id IN (' + ids.join(',') + ')').all();
    const prev = {}; for (const x of pe) prev[x.id] = x.pe;
    const score = (m, pen) => {
      const a = wins.map(w => w.L / w.tr.reduce((s, t) => s + kmEquiv(t, prev[t.id], m), 0));
      const mean = a.reduce((x, y) => x + y, 0) / a.length, sd = Math.sqrt(a.reduce((x, y) => x + (y - mean) ** 2, 0) / a.length);
      const reg = pen ? 0.02 * Object.keys(FM_DEF).reduce((x, k) => x + ((m[k] - FM_DEF[k]) / FM_DEF[k]) ** 2, 0) : 0;
      return sd / mean + reg;
    };
    let best = FM_DEF, bs = score(FM_DEF, true);
    for (const cold of [0, 0.5, 1, 1.5, 2, 2.5, 3, 4]) for (const slow of [1.15, 1.25, 1.35, 1.5, 1.7]) for (const mid of [1, 1.06, 1.12, 1.2, 1.3]) for (const fast of [1, 1.08, 1.15, 1.25]) {
      const m = { cold, slow, mid, fast }, sc = score(m, true);
      if (sc < bs) { bs = sc; best = m; }
    }
    out.cv_before = round(score(FM_DEF, false) * 100, 1); out.cv_after = round(score(best, false) * 100, 1); out.m = best;
    out.applied = best !== FM_DEF && out.cv_after < out.cv_before * 0.85;
  }
  // Consumo base (l/100 por km equivalente) de tus depósitos cerrados: sirve para estimar cuando el aforador no ayuda
  if (wins.length) {
    const ids = wins.flatMap(w => w.tr.map(t => t.id));
    const { results: pe } = await env.DB.prepare('SELECT id, (SELECT MAX(end_ts) FROM trips t2 WHERE t2.end_ts <= trips.start_ts) pe FROM trips WHERE id IN (' + ids.join(',') + ')').all();
    const prev = {}; for (const x of pe) prev[x.id] = x.pe;
    const m = out.applied ? out.m : FM_DEF;
    const L = wins.reduce((a, w) => a + w.L, 0), E = wins.reduce((a, w) => a + w.tr.reduce((s, t) => s + kmEquiv(t, prev[t.id], m), 0), 0);
    if (E > 100) out.base = round(L / E * 100, 2);
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fuel_model', ?)").bind(JSON.stringify(out)).run();
  FM = out.applied ? out.m : null;
  return out;
}
async function fuelWeights(env, tr, avg, noGauge) {
  const prevEnd = {};
  const { results: pe } = await env.DB.prepare('SELECT id, start_ts, (SELECT MAX(end_ts) FROM trips t2 WHERE t2.end_ts <= trips.start_ts) pe FROM trips WHERE id IN (' + tr.map(t => t.id).join(',') + ')').all();
  for (const x of pe) prevEnd[x.id] = x.pe;
  return tr.map(t => {
    if (t.track || (t.km >= 40 && !noGauge)) { const g = t.fuel_used_l > 0 ? t.fuel_used_l / t.km * 100 : avg; return t.km * Math.min(avg * 1.6, Math.max(avg * 0.6, g)); }
    return kmEquiv(t, prevEnd[t.id], FM || FM_DEF) * avg;
  });
}
// Depósito sin cerrar: lo gastado desde que llenaste (por el aforador, que en total sí es fiable) se reparte igual
async function smoothOpenTank(env) {
  const r = await env.DB.prepare('SELECT * FROM refuels WHERE fuel_after >= 97 ORDER BY ts DESC LIMIT 1').first();
  if (!r) return null;
  const { results: tr } = await env.DB.prepare('SELECT id, km, fuel_used_l, start_ts, end_ts, avg_speed, elev, track FROM trips WHERE start_odo >= ? AND km > 0 ORDER BY start_ts').bind(r.odometer).all();
  if (!tr.length) return null;
  const snap = await env.DB.prepare("SELECT fuel_pct FROM snapshots WHERE fuel_pct IS NOT NULL ORDER BY ts DESC LIMIT 1").first();
  const ffr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
  const ff = ffr ? Number(ffr.v) : 1;
  const kmSum = tr.reduce((a, t) => a + t.km, 0);
  const q = await env.DB.prepare('SELECT SUM(fuel_used_l) l, SUM(km) km FROM trips WHERE COALESCE(track, 0) = 0 AND fuel_used_l > 0 AND km >= 3 AND start_ts > ? AND start_ts < ?').bind(Date.now() - 60 * 864e5, r.ts).first();
  const ref = q && q.km > 50 ? q.l / q.km * 100 : 7.5;
  // Con el depósito casi lleno el aforador aún no ha empezado a bajar de verdad: se usa tu consumo medio
  // Con el depósito muy lleno el aforador se queda en el 100 % muchos km: se mezcla con tu consumo medio y se va
  // confiando más en el aforador a medida que baja (del todo a partir de 40 puntos gastados)
  // Lo esperable sin aforador: cada trayecto según su tipo (ciudad, carretera, arranques en frío) con tu consumo base
  const fmk = await kvJson(env, 'fuel_model');
  let byAvg = kmSum * ref / 100;
  if (fmk && fmk.base > 3 && fmk.base < 20) {
    const pe = await env.DB.prepare('SELECT id, (SELECT MAX(end_ts) FROM trips t2 WHERE t2.end_ts <= trips.start_ts) pe FROM trips WHERE id IN (' + tr.map(t => t.id).join(',') + ')').all();
    const pm = {}; for (const x of pe.results) pm[x.id] = x.pe;
    byAvg = tr.reduce((a, t) => a + kmEquiv(t, pm[t.id], FM || FM_DEF) * fmk.base / 100, 0);
  }
  const drop = snap ? Math.max(0, r.fuel_after - snap.fuel_pct) : 0;
  const wg = snap && snap.fuel_pct < 99 ? Math.min(1, drop / 40) : 0;
  let total = wg * (drop / 100 * TANK_L * ff) + (1 - wg) * byAvg;
  const l100 = total / kmSum * 100;
  if (!(l100 > ref * 0.6 && l100 < ref * 1.6)) total = byAvg; // lectura rara: mejor la media
  // Mientras el aforador sigue alto, tampoco vale la lectura de cada viaje largo: todos por el modelo
  const w = await fuelWeights(env, tr, total / kmSum * 100, wg < 1);
  const ws = w.reduce((a, b) => a + b, 0);
  await env.DB.batch(tr.map((t, i) => env.DB.prepare('UPDATE trips SET fuel_used_l = ? WHERE id = ?').bind(round(total * w[i] / ws, 2), t.id)));
  return { trips: tr.length, l100: round(total / kmSum * 100, 2) };
}

async function reconcileTank(env, ts) {
  const r = await env.DB.prepare('SELECT * FROM refuels WHERE ts = ?').bind(ts).first();
  if (!r || !(r.fuel_after >= 97) || !(r.litres > 1)) return null;
  const p = await env.DB.prepare('SELECT * FROM refuels WHERE ts < ? AND fuel_after >= 97 ORDER BY ts DESC LIMIT 1').bind(ts).first();
  if (!p || !(r.odometer > p.odometer)) return null;
  const { results: tr } = await env.DB.prepare('SELECT id, km, fuel_used_l, start_ts, end_ts, avg_speed, elev, track FROM trips WHERE start_odo >= ? AND end_odo <= ? AND km > 0 ORDER BY start_ts').bind(p.odometer, r.odometer).all();
  const kmSum = tr.reduce((a, t) => a + t.km, 0);
  if (!tr.length || kmSum < (r.odometer - p.odometer) * 0.7) return null; // faltan trayectos: mejor no tocar
  const avg = r.litres / kmSum * 100;
  const w = await fuelWeights(env, tr, avg);
  const ws = w.reduce((a, b) => a + b, 0);
  await env.DB.batch(tr.map((t, i) => env.DB.prepare('UPDATE trips SET fuel_used_l = ? WHERE id = ?').bind(round(r.litres * w[i] / ws, 2), t.id)));
  return { trips: tr.length, l100: round(avg, 2) };
}

async function favName(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_station'").first();
  try { if (!row) return null; const f = JSON.parse(row.v); return [titleCase(f.name || ''), titleCase(f.town || '')].filter(Boolean).join(' ') || null; } catch (e) { return null; }
}

async function pumpPhoto(env, ts) {
  const ph = env.BACKUPS && await env.BACKUPS.get('foto-' + ts);
  if (!ph) throw httpError('Sin foto', 404);
  const [, b64] = ph.split(',');
  const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'access-control-allow-origin': '*' } });
}

// ---------- Preparar un día de circuito (antes) y revisar después ----------
async function trackPrep(env) {
  const [ts, maint, car, td] = await Promise.all([getTyreSet(env), listMaint(env), getLive(env), trackDays(env).catch(() => ({ days: [] }))]);
  const before = [], after = [];
  const add = (arr, k, title, text) => arr.push({ k, title, text });
  // Neumáticos: dibujo y hombros
  const L = ts.tread_last;
  if (L) {
    const zm = z => z == null ? null : typeof z === 'number' ? z : Math.min(...[z.o, z.c, z.i].filter(v => v != null));
    const min = Math.min(...['fl', 'fr', 'rl', 'rr'].map(k => zm(L[k])).filter(v => v != null));
    const since = car.odometer_km != null ? car.odometer_km - L.km : 0;
    const now = ts.tread_rate ? round(min - ts.tread_rate * since / 1000, 1) : min;
    add(before, now >= 4 ? 'ok' : now >= 3 ? 'w' : 'x', 'Dibujo', now >= 4 ? `≈${fmt(now, 1)} mm en la rueda más gastada: bien para pista.` : now >= 3 ? `≈${fmt(now, 1)} mm: vale para seco, pero en pista se calientan más y bajan rápido. Si llueve, mejor no.` : `≈${fmt(now, 1)} mm: muy justas para circuito. Cámbialas antes.`);
  } else add(before, 'i', 'Dibujo', 'Mide el dibujo (Taller → Medir dibujo) para saber si aguantan el día.');
  if (ts.rotate_in_km != null && ts.rotate_in_km < 1500) add(before, 'i', 'Permuta', `La permuta toca en ${fmt(Math.max(0, ts.rotate_in_km))} km: hazla antes de ir y llegas con las cuatro igual.`);
  // Presiones
  const ref = car.tyre_ref || {};
  add(before, 'i', 'Presiones', `Sal con tus presiones en frío (${fmt(ref.fl ?? 2.2, 1)} delante / ${fmt(ref.rl ?? 2.1, 1)} detrás). En pista suben 0,3–0,5 bar: mídelas nada más entrar a boxes y, si pasan de ~2,5 en caliente, quita aire hasta dejarlas ahí. Apunta lo que quitas para la próxima vez.`);
  // Frenos
  const fluid = maint.items.find(i => /l[ií]quido de frenos/i.test(i.name));
  if (fluid && fluid.last_date) {
    const months = (Date.now() - Date.parse(fluid.last_date)) / (30.4 * 86400e3);
    add(before, months <= 12 ? 'ok' : 'w', 'Líquido de frenos', months <= 12 ? `Cambiado hace ${Math.round(months)} meses: bien.` : `Cambiado hace ${Math.round(months)} meses. Con calor de pista el líquido viejo hierve y el pedal se va al fondo: purga o cámbialo (DOT 4 de alto punto de ebullición) antes de ir.`);
  } else add(before, 'w', 'Líquido de frenos', 'No sé cuándo se cambió. En pista es lo primero que falla (el pedal se va al fondo): si no lo recuerdas, cámbialo antes de ir y apúntalo en Taller.');
  const pads = maint.items.find(i => /pastilla/i.test(i.name));
  if (pads && pads.rem_km != null) add(before, pads.rem_km > 3000 ? 'ok' : 'w', 'Pastillas', pads.rem_km > 3000 ? `Según el cálculo les quedan ~${fmt(pads.rem_km)} km (en pista gastan 5 veces más): mira el grosor igualmente.` : `Les quedan poco (~${fmt(Math.max(0, pads.rem_km))} km de calle; en pista se gastan 5 veces más). Revísalas antes de ir.`);
  else add(before, 'i', 'Pastillas', 'Mira el grosor por los radios de la llanta (mínimo ~3 mm de material). En pista se gastan unas 5 veces más que en calle.');
  // Aceite y motor
  const oil = car.oil_life_pct;
  add(before, oil == null ? 'i' : oil >= 30 ? 'ok' : 'w', 'Aceite', `${oil != null ? `Vida del aceite ${oil} %. ` : ''}Comprueba el nivel con la varilla en llano y en frío: en pista el motor gasta algo de aceite y en curvas largas un nivel bajo puede dejar sin presión.${oil != null && oil < 30 ? ' Con tan poca vida, mejor cambiarlo antes.' : ''}`);
  // Gasolina
  const fuelL = car.fuel_pct != null ? car.fuel_pct / 100 * TANK_L : null;
  add(before, 'i', 'Gasolina', `En pista ${isFiesta() ? 'el ST' : 'el coche'} gasta unos 25–30 l/100: una tanda de 20 vueltas en Albacete son ~20 L. ${fuelL != null ? `Ahora llevas ~${fmt(fuelL, 0)} L. ` : ''}Ve con el depósito lleno y mira dónde repostar cerca del circuito.`);
  // Después: según el último día de circuito
  const last = (td.days || [])[0];
  const extraKm = ts.track_extra_km || 0;
  const lapsInfo = last ? `${fmt(last.km, 0)} km en ${last.circuit} el ${last.day}` : extraKm ? `${fmt(extraKm, 0)} km de circuito apuntados` : null;
  if (lapsInfo) add(after, 'i', 'Tu último día', lapsInfo + '.');
  add(after, 'i', 'Tornillos de rueda', 'Repasa el apriete de los tornillos con la llave dinamométrica al par del manual: con el calor de los frenos pueden aflojarse.');
  add(after, 'i', 'Presiones', 'Al día siguiente, en frío, vuelve a dejarlas a tus presiones de diario (si quitaste aire en pista, se quedarán bajas).');
  add(after, 'i', 'Neumáticos', 'Mide el dibujo en las tres zonas: verás cuánto se ha comido el hombro. Mira también que no haya goma levantada o "granos" (graining).');
  add(after, 'i', 'Frenos', 'Si el pedal estuvo largo o los frenos olían mucho, purga el líquido. Mira el grosor de las pastillas y que los discos no tengan grietas.');
  add(after, 'i', 'Aceite', 'Vuelve a mirar el nivel: si ha bajado, rellena con el mismo aceite.');
  return { before, after };
}

// ---------- Tu coche: nombre, modelo y depósito (para que la app valga para cualquier Ford conectado) ----------
async function carConfig(env) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'car_cfg'").first();
  const o = r ? JSON.parse(r.v) : {};
  return { name: o.name || '', model: o.model || '', tank_l: o.tank_l || TANK_L, hp: o.hp || null, nm: o.nm || null, kg: o.kg || null, color: o.color || '', color_src: o.color_src || '', color_name: o.color_name || '', has_pin: await hasPin(env) };
}
async function setCarConfig(env, b) {
  const cur = await carConfig(env);
  const t = Number(String(b.tank_l ?? '').replace(',', '.'));
  const numIn = (v, lo, hi, def) => { if (v === '' ) return null; const n = Number(String(v ?? '').replace(',', '.')); return n >= lo && n <= hi ? Math.round(n) : def; };
  const o = {
    hp: numIn(b.hp, 40, 1000, cur.hp), nm: numIn(b.nm, 50, 1500, cur.nm), kg: numIn(b.kg, 500, 4000, cur.kg),
    name: String(b.name ?? cur.name).trim().slice(0, 20),
    model: String(b.model ?? cur.model).trim().slice(0, 40),
    tank_l: t > 20 && t < 150 ? Math.round(t) : cur.tank_l,
    color: /^#[0-9a-f]{6}$/i.test(String(b.color || '')) ? String(b.color).toLowerCase() : cur.color,
    color_src: /^#[0-9a-f]{6}$/i.test(String(b.color || '')) && String(b.color).toLowerCase() !== cur.color ? 'user' : cur.color_src,
    color_name: /^#[0-9a-f]{6}$/i.test(String(b.color || '')) && String(b.color).toLowerCase() !== cur.color ? '' : cur.color_name
  };
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('car_cfg', ?)").bind(JSON.stringify(o)).run();
  TANK_L = o.tank_l; CAR_MODEL = o.model || ''; CAR_LABEL = o.name || o.model || 'Tu coche'; CAR_HP = o.hp || 0; CAR_NM = o.nm || 0; CAR_KG = o.kg || 0;
  return o;
}

// ---------- Siri: "¿Cómo está el coche?" ----------
async function siriText(env) {
  const c = await getLive(env);
  const places = await getPlaces(env);
  const running = c.ignition && c.ignition !== 'off';
  const out = [];
  if (running) out.push(`El coche está en marcha${c.speed_kmh ? ' a ' + c.speed_kmh + ' kilómetros por hora' : ''}.`);
  else {
    const where = c.location ? placeAt(c.location.lat, c.location.lon, places) || await geoName(env, c.location.lat, c.location.lon) : null;
    const open = [...(c.doors_open || []), ...(c.windows_open || [])];
    const old = c.lock_ts && Date.now() - c.lock_ts > 3600e3 ? `, según el último dato de las ${hhmm(c.lock_ts)}` : '';
    out.push(c.locked === false ? `Ojo: el coche está abierto${where ? ' en ' + where : ''}${old}.` : `El coche está cerrado${where ? ' en ' + where : ''}.`);
    if (open.length) out.push('Abierto: ' + open.join(', ') + '.');
  }
  if (c.fuel_pct != null) out.push(`Gasolina al ${Math.round(c.fuel_pct)} por ciento${c.range_km ? ', unos ' + c.range_km + ' kilómetros' : ''}.`);
  if (c.tyres) {
    const low = c.tyres_low || [];
    out.push(low.length ? `Revisa la presión: ${low.map(k => ({ fl: 'delantera izquierda', fr: 'delantera derecha', rl: 'trasera izquierda', rr: 'trasera derecha' })[k] || k).join(' y ')}.` : 'Las ruedas están bien.');
  }
  if (!running) {
    if (c.battery_v != null) out.push(c.battery_v >= 12.4 ? 'Batería correcta.' : `Batería baja, a ${String(c.battery_v).replace('.', ',')} voltios.`);
    else if (c.battery_soc != null) out.push(c.battery_soc >= 70 ? 'Batería correcta.' : `Batería al ${c.battery_soc} por ciento.`);
  }
  if (c.fuel_pct != null && c.fuel_pct < 30) {
    const a = await refuelAdvice(env).catch(() => null);
    if (a && a.short) out.push(a.short);
  }
  try { const now = Date.now(), w = await weekStats(env, now - 7 * 86400e3, now, await priceFinder(env)); if (w.km >= 1) out.push(`Esta semana llevas ${Math.round(w.km)} kilómetros y unos ${fmt(w.eur, 0)} euros de gasolina.`); } catch (e) {}
  try { const a = await anomalies(env, true); if (a.length) out.push('Ojo: ' + a[0].title.replace(/^\S+\s/, '').toLowerCase() + '.'); } catch (e) {}
  return out.join(' ');
}

// ---------- Histórico de precios de tu gasolinera (Ministerio, día a día) y consejo de repostaje ----------
const FUEL_HIST_API = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestresHist/FiltroProvincia/';
async function priceHistBackfill(env) {
  const fr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_station'").first();
  if (!fr) return;
  const f = JSON.parse(fr.v);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_prices'").first();
  const hist = row ? JSON.parse(row.v) : [];
  const have = new Set(hist.filter(h => h.id == null || h.id === f.id).map(h => h.d));
  const tried = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_hist_tried'").first();
  const skip = new Set(tried ? JSON.parse(tried.v) : []);
  const waitRow = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_hist_wait'").first();
  const waiting = waitRow && Date.now() - Number(waitRow.v) < 3600e3;
  let day = null;
  for (let i = 1; i <= 90; i++) {
    if (waiting && i <= 2) continue;
    const d = new Date(Date.now() + tzOff(Date.now()) - i * 86400e3).toISOString().slice(0, 10);
    if (!have.has(d) && !skip.has(f.id + d)) { day = d; break; }
  }
  if (!day) return;
  const [y, mo, dd] = day.split('-');
  let p95 = null, p98 = null, avg95 = null;
  try {
    const r = await fetch(FUEL_HIST_API + `${dd}-${mo}-${y}/${f.prov}`, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (FiestaSTGaraje)' } });
    if (r.ok) {
      const j = await r.json();
      const n = v => { const x = parseFloat(String(v || '').replace(',', '.')); return isNaN(x) ? null : x; };
      const L = j.ListaEESSPrecio || [];
      const s = L.find(x => x.IDEESS === f.id);
      if (s) { p95 = n(s[FUEL_FIELDS['95']]); p98 = n(s[FUEL_FIELDS['98']]); }
      const all = L.map(x => n(x[FUEL_FIELDS['95']])).filter(Boolean).sort((a, b) => a - b);
      if (all.length) avg95 = all[Math.floor(all.length / 2)];
    }
  } catch (e) { /* se reintenta otro día */ }
  if (p95 == null && p98 == null) {
    // Los últimos 2 días puede que aún no estén publicados: no se marcan, se reintentan otro rato
    if (Date.now() - Date.parse(day + 'T00:00:00Z') < 3 * 86400e3) { await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_hist_wait', ?)").bind(String(Date.now())).run(); return; }
    skip.add(f.id + day);
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_hist_tried', ?)").bind(JSON.stringify([...skip].slice(-200))).run();
    return;
  }
  hist.push({ d: day, id: f.id, p95, p98, med95: avg95 });
  hist.sort((a, b) => a.d < b.d ? -1 : 1);
  while (hist.length > 180) hist.shift();
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_prices', ?)").bind(JSON.stringify(hist)).run();
}

const DIAS = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
async function refuelAdvice(env) {
  const type = await userFuelType(env);
  const fav = await favStation(env, type).catch(() => null);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_prices'").first();
  const hist = (row ? JSON.parse(row.v) : []).filter(h => h['p' + type] != null && (!fav || h.id == null || h.id === fav.id));
  const key = 'p' + type;
  const today = fav && !fav.missing ? fav.price : (hist.length ? hist[hist.length - 1][key] : null);
  if (today == null || hist.length < 10) return { ready: false, days: hist.length, today, station: fav ? `${fav.name} ${titleCase(fav.town)}` : null };
  const last30 = hist.slice(-30).map(h => h[key]);
  const mean = last30.reduce((a, b) => a + b, 0) / last30.length;
  const min = Math.min(...last30), max = Math.max(...last30);
  // Patrón por día de la semana: diferencia con la media de su semana (quita la tendencia)
  const dev = Array.from({ length: 7 }, () => []);
  hist.forEach((h, i) => {
    const win = hist.slice(Math.max(0, i - 3), i + 4).map(x => x[key]);
    const m = win.reduce((a, b) => a + b, 0) / win.length;
    dev[new Date(h.d + 'T12:00:00Z').getUTCDay()].push(h[key] - m);
  });
  const wd = dev.map((a, i) => ({ i, n: a.length, v: a.length ? a.reduce((x, y) => x + y, 0) / a.length : null })).filter(x => x.n >= 3);
  const best = wd.length >= 5 ? wd.reduce((a, b) => (b.v < a.v ? b : a)) : null;
  const worst = wd.length >= 5 ? wd.reduce((a, b) => (b.v > a.v ? b : a)) : null;
  const pattern = best && worst && worst.v - best.v >= 0.006 ? { best: DIAS[best.i], best_cts: round(-best.v * 100, 1), worst: DIAS[worst.i], worst_cts: round(worst.v * 100, 1) } : null;
  // Tendencia: últimos 7 días
  const l7 = hist.slice(-7).map(h => h[key]);
  const trend = l7.length >= 5 ? round((l7[l7.length - 1] - l7[0]) * 100, 1) : null;
  const diff = round((today - mean) * 100, 1); // céntimos sobre la media
  const todayIdx = new Date(Date.now() + tzOff(Date.now())).getUTCDay();
  let verdict, short;
  const min90 = Math.min(...hist.map(h => h[key]));
  const tr30 = round((today - last30[0]) * 100, 0);
  if (today <= min + 0.002 || diff <= -1) { verdict = 'llena'; short = `Hoy está ${fmt(-diff, 1)} céntimos por debajo de su media${today <= min90 + 0.001 ? ', el precio más bajo de los últimos 3 meses' : ''}: buen día para llenar.${tr30 <= -5 ? ` Lleva semanas bajando (${fmt(tr30, 0)} cts en un mes), pero esperar es apostar.` : ''}`; }
  else if (diff >= 1.5) { verdict = 'espera'; short = `Hoy está ${fmt(diff, 1)} céntimos por encima de su media${pattern ? `; suele estar más barata los ${pattern.best}` : ''}. Si puedes, pon lo justo y llena luego.`; }
  else { verdict = 'normal'; short = pattern && pattern.best !== DIAS[todayIdx] ? `Precio normal hoy; los ${pattern.best} suele estar ${fmt(pattern.best_cts, 1)} céntimos más barata.` : 'Precio normal hoy.'; }
  const pts = hist.length;
  return { ready: true, today, mean: round(mean, 3), min, max, diff_cts: diff, trend_cts: trend, pattern, verdict, short, days: pts,
    station: fav ? `${fav.name} ${titleCase(fav.town)}` : null, fill_eur: round(today * TANK_L, 0) };
}

// ---------- Resumen de un mes ----------
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
// ---------- IA: pregúntale a tu coche, comentarios y cosas raras ----------
const AI_TEXT = ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it'];
async function aiText(env, messages, max = 400) {
  if (!env.AI) return null;
  for (const model of AI_TEXT) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: max, temperature: 0.2 });
      const r = out?.response ?? out?.choices?.[0]?.message?.content ?? null;
      if (typeof r === 'string' && r.trim()) return r.trim();
    } catch (e) { console.error('ia', model, e); }
  }
  return null;
}
// Diferencia con UTC de la hora de España en ese momento (1 h en invierno, 2 h en verano)
const TZF = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Madrid', timeZoneName: 'shortOffset' });
function tzOff(ts) {
  try { const v = TZF.formatToParts(new Date(ts)).find(x => x.type === 'timeZoneName').value; const m = v.match(/GMT([+-]\d+)(?::(\d+))?/); return m ? (Number(m[1]) * 60 + (m[2] ? Math.sign(Number(m[1])) * Number(m[2]) : 0)) * 60e3 : 3600e3; }
  catch (e) { return 3600e3; }
}
const dEs = ts => new Date(ts + tzOff(ts)).toISOString().slice(0, 16).replace('T', ' ');
// Todo lo que sabe la app del coche, en texto compacto para la IA
async function carContext(env) {
  const out = [], add = (t, f) => out.push('## ' + t + '\n' + f);
  const safe = async (t, fn) => { try { const x = await fn(); if (x) add(t, x); } catch (e) { console.error('ctx', t, e); } };
  const cfg = await carConfig(env).catch(() => ({}));
  await safe('Coche', async () => {
    const snap = await env.DB.prepare('SELECT ts, data FROM snapshots ORDER BY ts DESC LIMIT 1').first();
    const c = snap ? JSON.parse(snap.data) : {};
    const places = await getPlaces(env), at = c.location ? placeAt(c.location.lat, c.location.lon, places) : null;
    return `${cfg.model || 'coche'} (${cfg.name || ''}), depósito ${TANK_L} L. Último dato ${dEs(snap.ts)}: ${c.odometer_km ?? c.odometer} km, gasolina ${c.fuel_pct} %, autonomía del coche ${c.range_km} km, ` +
      `presiones ${JSON.stringify(c.tyres || {})} bar, vida del aceite ${c.oil_life_pct ?? c.oil_life ?? '?'} %, batería ${c.battery_v ?? '?'} V, motor ${c.ignition}, cerrado ${c.locked ?? '?'}, aparcado en ${at || (c.location ? c.location.lat.toFixed(4) + ',' + c.location.lon.toFixed(4) : '?')}.`;
  });
  await safe('Lugares guardados', async () => (await getPlaces(env)).map(p => p.name).join(', '));
  await safe('Meses', async () => {
    const now = new Date(Date.now() + tzOff(Date.now())), ym = d => d.toISOString().slice(0, 7);
    const ms = [];
    for (let i = 0; i < 3; i++) ms.push(await monthStats(env, ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)))));
    return ms.map(m => `${m.label}: ${m.trips} trayectos, ${m.km} km, ${m.hours} h, ${m.l100 ?? '?'} l/100, gasolina repostada ${m.fuel_eur} € (${m.refuel_l} L), otros gastos ${m.other_eur} €, punta ${m.vmax ?? '?'} km/h, días circuito ${m.track}`).join('\n');
  });
  await safe('Depósito y repostajes', async () => {
    const rf = await getRefuels(env);
    const tk = rf.tank || {};
    const head = `Depósito actual: ${tk.km ?? '?'} km desde que llenaste, ${tk.used_l ?? '?'} L gastados, quedan ~${tk.left_l ?? '?'} L, autonomía app ${tk.range_km ?? '?'} km (coche ${tk.car_range_km ?? '?'}). Depósito anterior: ${rf.prev_tank ? rf.prev_tank.l100 + ' l/100' : '?'}. 98 este año: ${rf.l98_year} L, ${rf.extra98_year} € más que con 95.`;
    return head + '\n' + rf.refuels.slice(0, 15).map(x => `${dEs(x.ts)} ${x.station || '?'} ${x.litres ?? '?'} L ${x.price_total ?? '?'} € (${x.price_l ?? '?'} €/L, ${x.fuel || '95'}) a ${x.odometer} km`).join('\n') +
      (rf.split ? '\nGasto por tipo (60 días): ' + rf.split.map(c => `${c.label} ${c.km} km ${c.l100} l/100 ${c.eur_month} €/mes`).join('; ') : '');
  });
  await safe('Trayectos (más recientes primero)', async () => {
    const { trips, commute } = await listTrips(env, 80);
    return trips.map(t => `#${t.n} ${dEs(t.start_ts)}→${dEs(t.end_ts).slice(11)} ${t.track ? 'CIRCUITO ' + (t.circuit || '') : (t.from || '?') + ' → ' + (t.to || '?')} ${t.km} km, ${Math.round(t.duration_s / 60)} min, media ${t.avg_speed} km/h, punta ${t.max_speed ?? '?'}, ${t.fuel_used_l != null && t.km ? round(t.fuel_used_l / t.km * 100, 1) + ' l/100' : ''}, ${t.cost_eur ?? '?'} €`).join('\n') +
      (commute && commute.length ? '\nTrayectos de siempre: ' + commute.map(c => `${c.route}: ${c.count} viajes, media ${c.avg_min} min, mejor ${c.best_min} min, ${c.avg_cost} €`).join('; ') : '');
  });
  await safe('Precio de la gasolina en tu gasolinera favorita', async () => { const x = await refuelAdvice(env); const { days, ...rest } = x; return JSON.stringify(rest); });
  await safe('Escapadas', async () => (await outings(env)).outings.map(o => `${dEs(o.start_ts).slice(0, 10)} ${o.town || o.place}: ${o.km} km, ${round(o.drive_s / 3600, 1)} h, ${o.cost_eur} €, ${o.l100} l/100, altura máx ${o.max_alt ?? '?'} m`).join('\n'));
  await safe('Revisión automática', async () => { const sc = await kvJson(env, 'selfcheck'); const r0 = sc && sc.runs && sc.runs[0]; return r0 ? [...r0.fixed.map(x => 'corregido: ' + x.msg), ...r0.needs.map(x => 'pendiente: ' + x.msg)].join('\n') || 'todo en orden' : 'sin datos'; });
  await safe('Taller', async () => (await listMaint(env)).items.map(i => `${i.name}: ${i.status || 'sin configurar'}${i.last_date ? ', último ' + i.last_date + (i.last_km ? ' a ' + i.last_km + ' km' : '') : ''}${i.eta ? ', toca ~' + i.eta : ''}${i.oil_km_left != null ? ', faltan ~' + i.oil_km_left + ' km' : ''}`).join('\n'));
  await safe('Neumáticos', async () => { const t = await getTyreSet(env); return t && t.model ? `${t.model} ${t.size || ''}, montados ${t.mounted_date || '?'} a ${t.mounted_km ?? '?'} km, ${t.km ?? '?'} km hechos (${t.track_km} km en ${t.track_days} días de circuito), rotar en ${t.rotate_in_km ?? '?'} km, quedan ~${t.left_km ?? '?'} km${t.eta ? ' (hacia ' + t.eta + ')' : ''}${t.tread_now ? ', dibujo estimado ahora ' + JSON.stringify(t.tread_now) + ' mm' : ''}${t.cold ? ', últimas presiones en frío ' + JSON.stringify(t.cold) : ''}, presiones de diario ${JSON.stringify(await getTyrePrefs(env))}` : null; });
  await safe('Gastos del año', async () => { const e = await listExpenses(env, new Date().getFullYear()); return `Total ${e.total} € (${JSON.stringify(e.by_cat)}), ${e.km} km, ${e.eur_km ?? '?'} €/km` ; });
  return out.join('\n\n').slice(0, 24000);
}
// Cosas raras: compara lo último con lo normal de TU coche. Cada aviso se repite como mucho una vez por semana.
async function anomalies(env, all) {
  const out = [], now = Date.now(), D = 864e5;
  const once = async (k, a) => {
    if (all) { out.push(a); return; }
    const r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind('anom_' + k).first();
    if (r && now - Number(r.v) < 7 * D) return;
    await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('anom_' + k, String(now)).run();
    out.push(a);
  };
  // 1) Consumo: últimos 14 días frente a los 60 anteriores (sin circuito)
  try {
    const q = (a, b) => env.DB.prepare('SELECT SUM(fuel_used_l) l, SUM(km) km FROM trips WHERE COALESCE(track, 0) = 0 AND km >= 3 AND fuel_used_l > 0 AND start_ts >= ? AND start_ts < ?').bind(a, b).first();
    const n = await q(now - 14 * D, now), b = await q(now - 75 * D, now - 14 * D);
    if (n && b && n.km >= 80 && b.km >= 200) {
      const ln = n.l / n.km * 100, lb = b.l / b.km * 100;
      if (ln > lb * 1.2) await once('fuel', { title: '⛽ Estás gastando más de lo normal', url: '#datos', tag: 'anom-fuel',
        body: `Las dos últimas semanas vas a ${fmt(ln, 1)} l/100 y lo normal en tu coche es ${fmt(lb, 1)} (+${Math.round((ln / lb - 1) * 100)} %). Si no has cambiado de forma de conducir, mira presiones, filtro de aire o si llevas peso de más.` });
    }
  } catch (e) { console.error('anom fuel', e); }
  // 2) Rueda que pierde aire poco a poco: baja más que las otras tres en las lecturas en frío (el frío baja las cuatro por igual)
  try {
    const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'cold_tyres'").first();
    const h = r ? JSON.parse(r.v).filter(x => now - x.ts < 21 * D) : [];
    if (h.length >= 4) {
      const a = h[0], z = h[h.length - 1], keys = ['fl', 'fr', 'rl', 'rr'], name = { fl: 'delantera izquierda', fr: 'delantera derecha', rl: 'trasera izquierda', rr: 'trasera derecha' };
      const drop = Object.fromEntries(keys.filter(k => a[k] != null && z[k] != null).map(k => [k, a[k] - z[k]]));
      for (const k of Object.keys(drop)) {
        const others = Object.keys(drop).filter(x => x !== k).map(x => drop[x]);
        if (others.length < 2) continue;
        const extra = drop[k] - others.reduce((s, x) => s + x, 0) / others.length;
        if (extra >= 0.1) await once('tyre_' + k, { title: '🛞 Una rueda pierde aire', url: '#taller', tag: 'anom-tyre',
          body: `La ${name[k]} ha bajado ${fmt(extra, 2)} bar más que las otras en ${Math.round((z.ts - a.ts) / D)} días (en frío: de ${fmt(a[k], 2)} a ${fmt(z[k], 2)}). Puede ser un pinchazo lento o la válvula: revísala.` });
      }
    }
  } catch (e) { console.error('anom tyre', e); }
  // 3) Batería en reposo bajando: media de los mínimos diarios de los últimos 5 días frente a los 25 anteriores
  try {
    const { results } = await env.DB.prepare("SELECT date(ts / 1000, 'unixepoch') d, MIN(battery_v) v FROM snapshots WHERE battery_v IS NOT NULL AND json_extract(data, '$.ignition') = 'off' AND ts > ? GROUP BY d ORDER BY d").bind(now - 30 * D).all();
    if (results.length >= 10) {
      const last = results.slice(-5), prev = results.slice(0, -5), avg = x => x.reduce((s, y) => s + y.v, 0) / x.length;
      const ln = avg(last), lp = avg(prev);
      if (lp - ln >= 0.2 && ln < 12.35) await once('battery', { title: '🔋 La batería va a menos', url: '#motor', tag: 'anom-batt',
        body: `En reposo está a ${fmt(ln, 2)} V de media estos días y antes a ${fmt(lp, 2)} V. Si haces trayectos muy cortos, uno largo la recarga; si sigue bajando, que te la midan en el taller.` });
    }
  } catch (e) { console.error('anom batt', e); }
  return out;
}

async function askCar(env, body) {
  const q = String(body.q || '').trim().slice(0, 500);
  if (!q) throw httpError('Escribe una pregunta', 400);
  const ctx = await carContext(env);
  const cfg = await carConfig(env).catch(() => ({}));
  const sys = `Eres el asistente de la app del coche${cfg.name ? ' "' + cfg.name + '"' : ''}. Hoy es ${dEs(Date.now())} (hora de España). ` +
    'Responde siempre en español de España, tuteando, corto y directo: máximo 5 frases o una lista corta. Usa SOLO los datos de abajo; ' +
    'si algo no está en los datos, dilo y no lo inventes. Haz las cuentas con cuidado. Decimales con coma. No uses tablas.\n\nDATOS DEL COCHE:\n' + ctx;
  const hist = (Array.isArray(body.history) ? body.history : []).slice(-6).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
    .map(m => ({ role: m.role, content: m.text.slice(0, 1500) }));
  const a = await aiText(env, [{ role: 'system', content: sys }, ...hist, { role: 'user', content: q }], 500);
  if (!a) throw httpError('La IA no ha respondido, prueba otra vez', 503);
  return { answer: a };
}

async function monthStats(env, ym) {
  const [y, m] = ym.split('-').map(Number);
  const a = Date.UTC(y, m - 1, 1) - 3600e3, b = Date.UTC(y, m, 1) - 3600e3;
  const t = await env.DB.prepare('SELECT COUNT(*) n, SUM(km) km, SUM(duration_s) s, SUM(fuel_used_l) l, MAX(max_speed) vmax, SUM(CASE WHEN track = 1 THEN 1 ELSE 0 END) track FROM trips WHERE start_ts >= ? AND start_ts < ?').bind(a, b).first();
  const r = await env.DB.prepare('SELECT COUNT(*) n, SUM(litres) l, SUM(price_total) eur FROM refuels WHERE ts >= ? AND ts < ?').bind(a, b).first();
  const e = (await rawExpenses(env)).filter(x => x.date && x.date.slice(0, 7) === ym).reduce((s, x) => s + (x.eur || 0), 0);
  return { ym, label: MESES[m - 1] + ' ' + y, trips: t.n || 0, km: round(t.km || 0, 0), hours: round((t.s || 0) / 3600, 1), fuel_l: round(t.l || 0, 1),
    l100: t.km > 50 ? round(t.l / t.km * 100, 1) : null, vmax: t.vmax, track: t.track || 0, refuels: r.n || 0, refuel_l: round(r.l || 0, 1), fuel_eur: round(r.eur || 0, 2), other_eur: round(e, 2) };
}
// Trayectos que Ford no mandó: si el cuentakilómetros salta 3 km o más entre dos viajes, se apunta un "trayecto sin datos"
// entre el final de uno y el principio del otro, para que los km y la gasolina del mes y del año cuadren con el coche
async function ghostFill(env) {
  const { results } = await env.DB.prepare(`SELECT a.end_ts ae, a.end_odo ao, a.end_lat alat, a.end_lon alon, b.start_ts bs, b.start_odo bo, b.start_lat blat, b.start_lon blon
    FROM trips a JOIN trips b ON b.id = (SELECT id FROM trips c WHERE c.start_ts > a.start_ts ORDER BY start_ts LIMIT 1)
    WHERE b.start_odo - a.end_odo >= 3 AND a.end_lat IS NOT NULL AND b.start_lat IS NOT NULL`).all();
  if (!results.length) return 0;
  const fm = await kvJson(env, 'fuel_model');
  const base = fm && fm.base > 3 && fm.base < 20 ? fm.base : 7.5;
  for (const g of results) {
    const km = round(g.bo - g.ao, 1);
    const s0 = Math.max(g.ae + 60e3, g.bs - 180e3), s1 = Math.max(s0 + 1e3, g.bs - 60e3);
    await env.DB.prepare(`INSERT INTO trips (start_ts, end_ts, start_odo, end_odo, km, duration_s, avg_speed, max_speed, fuel_used_l,
      start_lat, start_lon, end_lat, end_lon, points, track, ghost) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, 0, 1)`)
      .bind(s0, s1, g.ao, g.bo, km, round(km * base * 1.05 / 100, 2), g.alat, g.alon, g.blat, g.blon,
        JSON.stringify([[g.alat, g.alon, 0, s0], [g.blat, g.blon, 0, s1]])).run();
  }
  return results.length;
}

// El año en el coche: km, gasolina, gastos, escapadas y lo mejor y lo peor
async function yearSummary(env, y) {
  const nowL = new Date(Date.now() + tzOff(Date.now()));
  const year = /^\d{4}$/.test(y || '') ? Number(y) : nowL.getUTCFullYear();
  const ta = Date.UTC(year, 0, 1) - 3600e3, tb = Date.UTC(year + 1, 0, 1) - 3600e3;
  const { results: tr } = await env.DB.prepare('SELECT id, start_ts, km, duration_s, fuel_used_l, max_speed, track, ghost, points FROM trips WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts').bind(ta, tb).all();
  const price = await priceFinder(env);
  const km = round(tr.reduce((a, t) => a + (t.km || 0), 0), 0);
  const litres = round(tr.reduce((a, t) => a + (t.fuel_used_l || 0), 0), 1);
  const fuelEur = round(tr.reduce((a, t) => a + (t.fuel_used_l || 0) * price(t.start_ts), 0), 2);
  const days = new Set(tr.filter(t => !t.ghost).map(t => new Date(t.start_ts + tzOff(t.start_ts)).toISOString().slice(0, 10))).size;
  const driveH = round(tr.reduce((a, t) => a + (t.duration_s || 0), 0) / 3600, 0);
  const real = tr.filter(t => !t.ghost && !t.track && t.km >= 10 && t.fuel_used_l > 0).map(t => ({ id: t.id, ts: t.start_ts, km: t.km, l100: round(t.fuel_used_l / t.km * 100, 1) }));
  const best = real.length ? real.reduce((a, b) => b.l100 < a.l100 ? b : a) : null, worst = real.length ? real.reduce((a, b) => b.l100 > a.l100 ? b : a) : null;
  const longest = tr.filter(t => !t.ghost).reduce((a, b) => !a || b.km > a.km ? b : a, null);
  const { results: rf } = await env.DB.prepare('SELECT * FROM refuels WHERE ts >= ? AND ts < ?').bind(ta, tb).all();
  const rfEur = round(rf.reduce((a, r) => a + (r.price_total || 0), 0), 2), rfL = round(rf.reduce((a, r) => a + (r.litres || 0), 0), 1);
  const priced = rf.map(r => ({ ...r, pl: r.price_total && r.litres ? r.price_total / r.litres : r.price_l })).filter(r => r.pl);
  const cheapest = priced.length ? priced.reduce((a, b) => b.pl < a.pl ? b : a) : null;
  let saved = null;
  try { const g = await getRefuels(env); saved = g.savings && new Date().getUTCFullYear() === year ? g.savings.year_eur : null; } catch (e) {}
  const exp = (await rawExpenses(env)).filter(e => String(e.date || '').startsWith(String(year)));
  const expEur = round(exp.reduce((a, e) => a + (Number(e.eur) || 0), 0), 2);
  let outs = [];
  try { outs = (await outings(env)).outings.filter(o => o.start_ts >= ta && o.start_ts < tb); } catch (e) {}
  const total = round((rfEur || fuelEur) + expEur, 2);
  const o = { year, km, litres, l100: km ? round(litres / km * 100, 1) : null, fuel_eur: fuelEur, refuels: rf.length, refuel_eur: rfEur, refuel_l: rfL,
    cheapest: cheapest ? { price: round(cheapest.pl, 3), station: cheapest.station, ts: cheapest.ts } : null, saved_eur: saved,
    expenses_eur: expEur, total_eur: total, eur_km: km ? round(total / km * 100, 1) : null, trips: tr.filter(t => !t.ghost).length, days, drive_h: driveH,
    best, worst, longest: longest ? { id: longest.id, km: longest.km, ts: longest.start_ts } : null,
    outings: outs.map(x => ({ id: x.id, name: x.town || x.place || null, km: x.km, start_ts: x.start_ts })),
    track_days: new Set(tr.filter(t => t.track).map(t => new Date(t.start_ts).toISOString().slice(0, 10))).size,
    ghost_km: round(tr.filter(t => t.ghost).reduce((a, t) => a + t.km, 0), 0) };
  const parts = [`${fmt(km)} km en ${fmt(o.trips)} viajes (${fmt(days)} días al volante)`];
  if (o.l100) parts.push(`media ${fmt(o.l100, 1)} l/100`);
  parts.push(`${fmt(total, 0)} € en total (${fmt(o.eur_km, 1)} cént./km)`);
  if (outs.length) parts.push(`${outs.length} escapada${outs.length > 1 ? 's' : ''}`);
  if (saved > 0) parts.push(`${fmt(saved, 0)} € ahorrados repostando barato`);
  o.text = parts.join(' · ') + '.';
  return o;
}

async function monthSummary(env, ym) {
  const now = new Date(Date.now() + tzOff(Date.now()));
  ym = /^\d{4}-\d{2}$/.test(ym || '') ? ym : now.toISOString().slice(0, 7);
  const [y, m] = ym.split('-').map(Number);
  const prevYm = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const cur = await monthStats(env, ym), prev = await monthStats(env, prevYm);
  // Ida y vuelta al trabajo este mes
  const places = await getPlaces(env);
  const [ta, tb] = [Date.UTC(y, m - 1, 1) - 3600e3, Date.UTC(y, m, 1) - 3600e3];
  const { results } = await env.DB.prepare('SELECT points, km, fuel_used_l FROM trips WHERE start_ts >= ? AND start_ts < ?').bind(ta, tb).all();
  const price = await priceFinder(env);
  let wN = 0, wKm = 0, wL = 0;
  for (const t of results) {
    const pl = tripPlaces(JSON.parse(t.points || '[]'), places);
    if ([pl.from, pl.to].some(x => /portaventura|trabajo/i.test(x || ''))) { wN++; wKm += t.km || 0; wL += t.fuel_used_l || 0; }
  }
  const work = wN ? { trips: wN, km: round(wKm, 0), eur: round(wL * price(Date.now()), 2) } : null;
  const pct = (a, b) => b ? Math.round((a - b) / b * 100) : null;
  const parts = [`${fmt(cur.km)} km en ${cur.trips} trayectos`];
  if (cur.l100) parts.push(`${fmt(cur.l100, 1)} l/100`);
  if (cur.fuel_eur) parts.push(`${fmt(cur.fuel_eur, 2)} € en gasolina`);
  if (work) parts.push(`al trabajo ${work.trips} viajes (${fmt(work.eur, 2)} €)`);
  if (prev.km) { const d = pct(cur.km, prev.km); parts.push(`${d >= 0 ? '+' : ''}${d} % km que en ${prev.label.split(' ')[0]}`); }
  if (cur.l100 && prev.l100) parts.push(`consumo ${cur.l100 <= prev.l100 ? 'mejor' : 'peor'} que el mes anterior (${fmt(prev.l100, 1)})`);
  try {
    const os = (await outings(env)).outings.filter(o => o.start_ts >= ta && o.start_ts < tb);
    if (os.length) parts.push(`${os.length} escapada${os.length > 1 ? 's' : ''}: ${os.map(o => o.town || o.place || '?').join(', ')}`);
  } catch (e) {}
  return { ...cur, prev, work, km_vs_prev_pct: pct(cur.km, prev.km), text: parts.join(' · ') + '.' };
}

// ---------- Comparar con trayectos iguales (misma salida y llegada, ±400 m) ----------
async function sameTrips(env, t, pts) {
  if (!pts.length || t.track) return null;
  const a = pts[0], b = pts[pts.length - 1];
  if (distKm(a[0], a[1], b[0], b[1]) < 1) return null;
  const { results } = await env.DB.prepare('SELECT id, start_ts, km, duration_s, fuel_used_l, start_lat, start_lon, end_lat, end_lon FROM trips WHERE id != ? AND COALESCE(track, 0) = 0 AND start_lat IS NOT NULL AND end_lat IS NOT NULL').bind(t.id).all();
  const same = results.filter(o => distKm(a[0], a[1], o.start_lat, o.start_lon) < 0.4 && distKm(b[0], b[1], o.end_lat, o.end_lon) < 0.4 && o.km > t.km * 0.7 && o.km < t.km * 1.4);
  if (!same.length) return null;
  const all = [...same, t];
  const avgS = same.reduce((s, o) => s + o.duration_s, 0) / same.length;
  const best = all.reduce((x, y) => (y.duration_s < x.duration_s ? y : x));
  const lOk = same.filter(o => o.fuel_used_l && o.km >= 5);
  const avgL = lOk.length ? lOk.reduce((s, o) => s + o.fuel_used_l / o.km * 100, 0) / lOk.length : null;
  const rank = all.filter(o => o.duration_s < t.duration_s).length + 1;
  return { n: same.length, avg_s: Math.round(avgS), diff_s: Math.round(t.duration_s - avgS), best_s: best.duration_s, best_id: best.id, best_ts: best.start_ts,
    is_best: best.id === t.id, rank, of: all.length, avg_l100: avgL != null ? round(avgL, 1) : null,
    l100: t.fuel_used_l && t.km >= 5 ? round(t.fuel_used_l / t.km * 100, 1) : null };
}

// ---------- Salud y uso del motor ----------
async function engineStats(env, days) {
  const since = Date.now() - days * 86400e3;
  const { results: trips } = await env.DB.prepare('SELECT id, start_ts, end_ts, km, duration_s, max_rpm, max_oil, track FROM trips WHERE start_ts >= ? ORDER BY start_ts').bind(since).all();
  const { results: snaps } = await env.DB.prepare("SELECT data FROM snapshots WHERE ts >= ? AND json_extract(data, '$.ignition') != 'off' ORDER BY ts").bind(since - 3600e3).all();
  const seen = new Set(), S = [];
  for (const r of snaps) {
    let c; try { c = JSON.parse(r.data); } catch (e) { continue; }
    const k = c.data_ts || c.ts; if (seen.has(k)) continue; seen.add(k);
    const trip = trips.find(t => k >= t.start_ts - 60e3 && k <= t.end_ts + 60e3);
    if (!trip) continue;
    S.push({ ts: k, trip, spd: c.speed_kmh || 0, rpm: c.rpm || 0, temp: c.oil_c ?? c.coolant_c ?? null, tsrc: c.oil_c != null ? 'aceite' : c.coolant_c != null ? 'refrigerante' : null, bat: c.battery_v, gear: gearFrom(c.speed_kmh, c.rpm), thr: c.throttle_pct || 0, kw: powerKw(c) });
  }
  // Potencia: la de banco (Ajustes) y la que se usa de verdad (estimada con vueltas y acelerador)
  const pw = S.filter(p => p.kw != null);
  const topKw = pw.length ? pw.reduce((a, p) => p.kw > a.kw ? p : a) : null;
  const avgKw = pw.length ? pw.reduce((a, p) => a + p.kw, 0) / pw.length : 0;
  const power = CAR_HP && CAR_NM ? {
    hp: CAR_HP, nm: CAR_NM, kg: CAR_KG || null,
    kg_per_cv: CAR_KG ? Math.round(CAR_KG / CAR_HP * 100) / 100 : null, cv_per_t: CAR_KG ? Math.round(CAR_HP / CAR_KG * 1000) : null,
    curve: modelCurve(), samples: pw.length,
    max_cv: topKw ? Math.round(topKw.kw * 1.3596) : null, at_rpm: topKw ? topKw.rpm : null, at_ts: topKw ? topKw.ts : null, trip_id: topKw ? topKw.trip.id : null,
    avg_cv: pw.length ? Math.round(avgKw * 1.3596) : null,
    over_half_pct: pw.length ? Math.round(pw.filter(p => p.kw * 1.3596 >= CAR_HP / 2).length / pw.length * 100) : null,
    full_pct: pw.length ? Math.round(pw.filter(p => p.thr >= 90).length / pw.length * 100) : null
  } : null;
  const live = S.filter(p => p.rpm > 0);
  // Tiempo en cada franja de vueltas (cada lectura vale lo mismo: llegan cada ~2 min)
  const BANDS = [[0, 1100, 'Ralentí'], [1100, 2000, '1.100–2.000'], [2000, 2500, '2.000–2.500'], [2500, 3000, '2.500–3.000'], [3000, 4000, '3.000–4.000'], [4000, 5000, '4.000–5.000'], [5000, 9000, '+5.000']];
  const rpmBands = BANDS.map(([a, b, l]) => ({ label: l, n: live.filter(p => p.rpm >= a && p.rpm < b).length }));
  const gears = [1, 2, 3, 4, 5, 6].map(g => ({ gear: g, n: live.filter(p => p.gear === g).length }));
  const scatter = live.filter(p => p.spd > 0).slice(-500).map(p => [p.spd, p.rpm, p.gear || 0]);
  // Por trayecto: calentamiento, temperatura máxima, alternador, revoluciones en frío
  const per = trips.map(t => {
    const ps = S.filter(p => p.trip === t);
    const w = ps.find(p => p.temp != null && p.temp >= OIL_WARM);
    const temps = ps.map(p => p.temp).filter(v => v != null);
    const alt = ps.filter(p => p.rpm > 1500 && p.bat).map(p => p.bat);
    const cold = ps.filter(p => p.temp != null && p.temp < 70 && p.rpm > 3000);
    return { id: t.id, ts: t.start_ts, km: t.km, track: !!t.track, n: ps.length,
      warm_min: w ? Math.max(0, Math.round((w.ts - t.start_ts) / 60e3)) : null,
      reached: temps.length ? Math.max(...temps, t.max_oil || 0) >= OIL_WARM : (t.max_oil || 0) >= OIL_WARM,
      cold_start: temps.length ? temps[0] < 40 : null, max_temp: Math.max(t.max_oil || 0, ...temps, 0) || null,
      alt_v: alt.length ? r2(alt.reduce((a, b) => a + b, 0) / alt.length) : null, cold_revs: cold.length ? Math.max(...cold.map(p => p.rpm)) : null };
  });
  // Qué manda de verdad este coche: algunos (p. ej. el Focus ST Mk4) no dan a Ford las vueltas ni la velocidad
  const hasRpm = S.some(p => p.rpm > 0), hasSpeed = S.some(p => p.spd > 0);
  const tsrc = (S.find(p => p.tsrc) || {}).tsrc || null;
  // Si en trayectos de más de 25 min nunca llega a 80 °C, esa temperatura no sirve para saber si el motor se calienta
  const longT = per.filter(p => { const t = trips.find(x => x.id === p.id); return t && (t.duration_s || 0) >= 25 * 60 && p.max_temp != null; });
  const tempOk = per.some(p => p.max_temp != null && p.max_temp >= OIL_WARM) || (!longT.length && per.some(p => p.max_temp != null));
  const tempMaxLong = longT.length ? Math.max(...longT.map(p => p.max_temp)) : null;
  const road = per.filter(p => !p.track);
  const short = tempOk ? road.filter(p => !p.reached) : [];
  const coldRev = road.filter(p => p.cold_revs);
  const hot = per.filter(p => p.max_temp != null && p.max_temp >= 108);
  const altS = per.filter(p => p.alt_v != null);
  const altAvg = altS.length ? r2(altS.reduce((a, p) => a + p.alt_v, 0) / altS.length) : null;
  const altLow = altAvg != null && altAvg < 13.5;
  // Nota de cuidado del motor
  let score = 100; const tips = [];
  if (road.length && !tempOk) tips.push({ k: 'w', t: tempMaxLong != null ? `La temperatura que manda tu coche no pasa de ${fmt(tempMaxLong)} °C ni en trayectos largos, así que no sirve para saber si el motor se calienta: no cuenta en la nota.` : 'Tu coche no manda la temperatura del motor: no se puede saber si se calienta.' });
  if (road.length && !hasRpm) tips.push({ k: 'w', t: 'Tu coche no le manda a Ford las vueltas del motor, así que no se pueden ver las revoluciones, las marchas ni el alternador.' });
  if (road.length && (tempOk || hasRpm)) {
    const sp = short.length / road.length, cp = coldRev.length / road.length;
    if (!tempOk) {} else if (sp > 0.25) { score -= Math.min(25, Math.round((sp - 0.25) * 60)); tips.push({ k: 'w', t: `${Math.round(sp * 100)} % de trayectos sin llegar a temperatura: el aceite no se calienta del todo y acumula humedad y gasolina. Haz al menos un trayecto de 20 min seguidos a la semana.` }); }
    else tips.push({ k: 'ok', t: `Casi todos tus trayectos llegan a temperatura (${Math.round((1 - sp) * 100)} %).` });
    if (!hasRpm || !tempOk) {} else if (coldRev.length) { score -= Math.min(30, Math.round(cp * 80) + 5); tips.push({ k: 'w', t: `${coldRev.length} trayecto${coldRev.length > 1 ? 's' : ''} con más de 3.000 rpm en frío (máx. ${fmt(Math.max(...coldRev.map(p => p.cold_revs)))} rpm). El turbo y el aceite sufren: espera a ${OIL_WARM}° antes de apretar.` }); }
    else tips.push({ k: 'ok', t: 'Nunca lo has subido de vueltas en frío. 👌' });
  }
  if (hot.length) { score -= Math.min(30, hot.length * 15); tips.push({ k: 'x', t: `${hot.length} vez${hot.length > 1 ? 'es' : ''} la temperatura pasó de 108 °C. Revisa el nivel de refrigerante y que el electroventilador funcione.` }); }
  if (altLow) { score -= 10; tips.push({ k: 'w', t: `En marcha la tensión media es ${fmt(altAvg, 2)} V (lo normal: 13,8–14,7 V). Puede que el alternador o la batería empiecen a flojear.` }); }
  else if (altAvg != null) tips.push({ k: 'ok', t: `El alternador carga bien (${fmt(altAvg, 2)} V de media en marcha).` });
  score = Math.max(0, Math.min(100, score));
  // Vida del aceite por km (todo el histórico)
  const { results: oilR } = await env.DB.prepare("SELECT json_extract(data,'$.oil_life_pct') o, MIN(odometer) km, MIN(ts) ts FROM snapshots WHERE json_extract(data,'$.oil_life_pct') IS NOT NULL GROUP BY o ORDER BY km").all();
  const oRate = await oilRate(env);
  const kpd = await kmPerDay(env);
  const lastOil = oilR.length ? oilR[oilR.length - 1] : null;
  const odo = await currentOdo(env);
  let oilEta = null;
  if (lastOil && oRate && kpd > 1) { const left = Math.max(0, lastOil.o * oRate - (odo - lastOil.km)); oilEta = { km: Math.round(left), date: etaDate(left / kpd) }; }
  // Récords
  const allMax = await env.DB.prepare('SELECT MAX(max_rpm) r, MAX(max_oil) t FROM trips').first();
  const cruise = live.filter(p => p.spd >= 110 && p.spd <= 125);
  const total_s = trips.reduce((a, t) => a + (t.duration_s || 0), 0);
  const month0 = new Date(Date.now() + tzOff(Date.now())); month0.setUTCDate(1); month0.setUTCHours(0, 0, 0, 0);
  return {
    days, samples: live.length, trips: per.length, score, tips, has_rpm: hasRpm, has_speed: hasSpeed, temp_ok: tempOk, temp_src: tsrc, temp_max_long: tempMaxLong,
    rpm_bands: rpmBands, gears, gear_ratios: GEAR_KMH_PER_1000, gear_first: GEAR_FIRST, scatter, power,
    warm: per.filter(p => p.warm_min != null || !p.reached).map(p => ({ id: p.id, ts: p.ts, min: p.warm_min, reached: p.reached, km: p.km })),
    max_temp_trips: per.map(p => ({ id: p.id, ts: p.ts, t: p.max_temp })).filter(p => p.t),
    alternator: altS.map(p => ({ ts: p.ts, v: p.alt_v })), alt_avg: altAvg,
    oil: oilR.map(r => ({ km: r.km, ts: r.ts, pct: r.o })), oil_rate: oRate, oil_eta: oilEta,
    records: {
      max_rpm: allMax.r, max_temp: allMax.t,
      over4000_min: Math.round(live.filter(p => p.rpm >= 4000).length / Math.max(1, live.length) * total_s / 60),
      cruise_rpm: cruise.length ? Math.round(cruise.reduce((a, p) => a + p.rpm, 0) / cruise.length) : null,
      cold_starts_month: per.filter(p => p.cold_start && p.ts >= month0.getTime() - 3600e3).length,
      short_pct: road.length && tempOk ? Math.round(short.length / road.length * 100) : null
    }
  };
}

async function listTrips(env, limit) {
  const { results } = await env.DB.prepare(
    `SELECT id, start_ts, end_ts, km, duration_s, avg_speed, max_speed, max_rpm, max_oil, avg_throttle, rpm_high_pct, fuel_used_l,
     track, circuit, ghost, points FROM trips ORDER BY start_ts DESC LIMIT ?`
  ).bind(limit).all();
  const price = await priceFinder(env);
  const places = await getPlaces(env);
  const parsed = results.map(r => JSON.parse(r.points || '[]'));
  // Número de trayecto contando desde el primero de verdad (los ids saltan: los del modo de prueba se borraron)
  const { results: nums } = await env.DB.prepare('SELECT id, ROW_NUMBER() OVER (ORDER BY start_ts) n FROM trips').all();
  const num = Object.fromEntries(nums.map(x => [x.id, x.n]));
  const gc = await geoCached(env, parsed.flatMap(pp => pp.length ? [pp[0], pp[pp.length - 1]] : []));
  return {
    places,
    commute: commuteStats(results, places, price),
    trips: results.map(({ points, ...t }, i) => {
      const pp = parsed[i];
      Object.assign(t, tripPlaces(pp, places));
      if (pp.length && !t.circuit) {
        const a = pp[0], b = pp[pp.length - 1];
        if (!t.from) t.from = gc[geoKey(a[0], a[1])] || null;
        if (!t.to) t.to = gc[geoKey(b[0], b[1])] || null;
      }
      const sp = pp.map(p => p[2]);
      const n = 16, spark = [];
      if (sp.length > 1) for (let i = 0; i < n; i++) spark.push(sp[Math.round(i * (sp.length - 1) / (n - 1))]);
      return { ...t, n: num[t.id], spark, cost_eur: t.fuel_used_l != null ? round(t.fuel_used_l * price(t.start_ts), 2) : null };
    })
  };
}

// ---------- Desnivel de cada trayecto (Open-Meteo, gratis y sin clave) ----------
function resample(line, n) {
  if (line.length < 2) return line;
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + distKm(line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]));
  const tot = cum[cum.length - 1], out = [];
  if (!tot) return [line[0]];
  for (let k = 0, j = 0; k < n; k++) {
    const d = tot * k / (n - 1);
    while (j < cum.length - 2 && cum[j + 1] < d) j++;
    const f = (d - cum[j]) / ((cum[j + 1] - cum[j]) || 1);
    out.push([line[j][0] + (line[j + 1][0] - line[j][0]) * f, line[j][1] + (line[j + 1][1] - line[j][1]) * f, d]);
  }
  return out;
}
async function tripElev(env, t) {
  let line = [];
  try { const p = t.path ? JSON.parse(t.path) : null; if (p && p.legs) for (const l of p.legs) line.push(...l.c); } catch (e) {}
  if (line.length < 2) line = JSON.parse(t.points || '[]').map(p => [p[0], p[1]]);
  if (line.length < 2) return { none: 1 };
  const pts = resample(line, Math.min(100, Math.max(12, Math.round((t.km || 5) * 2))));
  const u = `https://api.open-meteo.com/v1/elevation?latitude=${pts.map(p => p[0].toFixed(5)).join(',')}&longitude=${pts.map(p => p[1].toFixed(5)).join(',')}`;
  const r = await fetch(u, { headers: UA });
  if (!r.ok) { if (r.status >= 400 && r.status < 500) return { none: 1 }; throw new Error('elev ' + r.status); }
  const el = (await r.json()).elevation;
  if (!Array.isArray(el) || el.length !== pts.length) return { none: 1 };
  // El modelo del terreno da picos en carreteras de montaña (toma la ladera, no la carretera): mediana de 5 puntos
  const raw = el.slice();
  for (let i = 0; i < el.length; i++) { const w = raw.slice(Math.max(0, i - 2), i + 3).sort((a, b) => a - b); el[i] = w[Math.floor(w.length / 2)]; }
  // Subida y bajada con un margen de 4 m para no sumar el ruido del modelo del terreno
  let up = 0, down = 0, ref = el[0];
  for (const e of el) { if (e - ref >= 4) { up += e - ref; ref = e; } else if (ref - e >= 4) { down += ref - e; ref = e; } }
  return { up: Math.round(up), down: Math.round(down), min: Math.round(Math.min(...el)), max: Math.round(Math.max(...el)),
    from: Math.round(el[0]), to: Math.round(el[el.length - 1]), prof: el.map((e, i) => [round(pts[i][2], 2), Math.round(e)]) };
}
async function elevBackfill(env) {
  const { results } = await env.DB.prepare("SELECT id, km, path, points FROM trips WHERE elev IS NULL AND COALESCE(track, 0) = 0 AND km >= 0.5 AND (path IS NOT NULL OR end_ts < ?) ORDER BY id DESC LIMIT 4").bind(Date.now() - 600e3).all();
  for (const t of results) {
    const e = await tripElev(env, t);
    await env.DB.prepare('UPDATE trips SET elev = ? WHERE id = ?').bind(JSON.stringify(e), t.id).run();
  }
}

async function getTrip(env, id) {
  const t = await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first();
  if (!t) throw httpError('Trayecto no encontrado', 404);
  t.n = (await env.DB.prepare('SELECT COUNT(*) c FROM trips WHERE start_ts <= ?').bind(t.start_ts).first()).c;
  let route = null;
  if (t.start_lat != null && t.end_lat != null) {
    const r = await env.DB.prepare(
      `SELECT COUNT(*) AS n, AVG(duration_s) AS dur, MIN(duration_s) AS best, AVG(avg_speed) AS spd,
        SUM(fuel_used_l) AS fuel, SUM(km) AS km FROM trips
       WHERE id != ? AND COALESCE(track, 0) = 0 AND round(start_lat, 2) = round(?, 2) AND round(start_lon, 2) = round(?, 2)
         AND round(end_lat, 2) = round(?, 2) AND round(end_lon, 2) = round(?, 2)`
    ).bind(id, t.start_lat, t.start_lon, t.end_lat, t.end_lon).first();
    if (r && r.n) route = { count: r.n, avg_duration_s: Math.round(r.dur), best_duration_s: r.best, avg_speed: Math.round(r.spd), avg_l100: r.km ? round(r.fuel / r.km * 100, 1) : null };
  }
  const price = await priceFinder(env);
  if (route) route.avg_cost_eur = r2(route.avg_l100 != null ? route.avg_l100 / 100 * t.km * price(t.start_ts) : null);
  const pts0 = JSON.parse(t.points || '[]');
  const path = await tripPath(env, t, pts0);
  const tp = tripPlaces(pts0, await getPlaces(env));
  if (pts0.length && !t.circuit && !t.track) {
    const a = pts0[0], b = pts0[pts0.length - 1];
    if (!tp.from) tp.from = await geoName(env, a[0], a[1]);
    if (!tp.to) tp.to = await geoName(env, b[0], b[1]);
  }
  // Con pocas lecturas la punta real se pierde: si sale menor que la media, no es fiable
  if (t.max_speed != null && t.avg_speed && t.max_speed < t.avg_speed) { t.max_speed_low = true; }
  const same = await sameTrips(env, t, pts0).catch(() => null);
  let elev = null; try { elev = t.elev ? JSON.parse(t.elev) : null; if (elev && elev.none) elev = null; } catch (e) {}
  return { ...t, ...tp, elev, points: pts0, path, same, route, ...(await tripSeries(env, t)), cost_eur: t.fuel_used_l != null ? round(t.fuel_used_l * price(t.start_ts), 2) : null, price_l: round(price(t.start_ts), 3) };
}

// Ruta por carretera: el coche solo manda un punto cada ~2 min, así que se calcula el camino real
// entre cada par de puntos (OSRM) y cada tramo conserva su velocidad. Se guarda para no pedirla otra vez.
function sparseTrip(pts) {
  if (pts.length < 2) return false;
  for (let i = 1; i < pts.length; i++) if ((pts[i][3] || 0) - (pts[i - 1][3] || 0) > 180e3 && distKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) > 0.5) return true;
  return false;
}
// Tramos de la ruta que son un rodeo: mucho más largos que la línea recta entre sus dos puntos
function badLegs(kms, wp) {
  const out = [];
  kms.forEach((k, i) => { const d = distKm(wp[i][0], wp[i][1], wp[i + 1][0], wp[i + 1][1]); if (k > d * 1.6 + 0.4) out.push(i); });
  return out;
}
async function tripPath(env, t, pts) {
  if (t.path) { try { const p = JSON.parse(t.path); if (p && p.legs) return p; } catch (e) {} }
  if (t.circuit || t.track || pts.length < 2) return null;
  // Puntos de paso: se saltan los que están a menos de 150 m del anterior (parado en un semáforo, etc.)
  let way = pts.filter((p, i) => i === 0 || i === pts.length - 1 || distKm(p[0], p[1], pts[i - 1][0], pts[i - 1][1]) > 0.15);
  if (way.length < 2) return null;
  if (way.length > 60) { const k = (way.length - 1) / 59; way = Array.from({ length: 60 }, (_, i) => way[Math.round(i * k)]); }
  try {
    // Rumbo de cada punto (hacia dónde ibas): evita que el router coja el carril contrario de una autovía y dé la vuelta
    const brg = (a, b) => { const y = Math.sin((b[1] - a[1]) * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180), x = Math.cos(a[0] * Math.PI / 180) * Math.sin(b[0] * Math.PI / 180) - Math.sin(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.cos((b[1] - a[1]) * Math.PI / 180); return Math.round((Math.atan2(y, x) * 180 / Math.PI + 360) % 360); };
    const ask = async (wp, bear) => {
      let url = 'https://router.project-osrm.org/route/v1/driving/' + wp.map(p => p[1].toFixed(5) + ',' + p[0].toFixed(5)).join(';') +
        '?overview=false&steps=true&geometries=geojson&continue_straight=false';
      if (bear) url += '&bearings=' + wp.map((p, i) => i === 0 || i === wp.length - 1 || !(p[2] > 15) ? '' : brg(wp[i - 1], wp[i + 1]) + ',60').join(';');
      const r = await fetch(url, { headers: { 'user-agent': 'fiesta-st-garaje (uso personal)' } });
      if (!r.ok) return { err: 'HTTP ' + r.status };
      const j = await r.json(), route = j.routes && j.routes[0];
      if (!route || !route.legs || route.legs.length !== wp.length - 1) return { err: 'sin ruta ' + (j.code || '') };
      return { route, km: route.distance / 1000, bad: badLegs(route.legs.map(l => l.distance / 1000), wp) };
    };
    // Mejor resultado: km creíbles y con menos tramos que dan rodeos
    const better = (a, b) => !b || b.err ? a : !a || a.err ? b : okKm(b.km) !== okKm(a.km) ? (okKm(b.km) ? b : a) : b.bad.length < a.bad.length ? b : a;
    // Si sale mucho más larga o corta que los km del cuentakilómetros, no es la que hiciste: se reintenta con el rumbo
    // y, si tampoco, solo con los puntos en los que ibas despacio o parado
    const okKm = km => !t.km || (km <= t.km * 1.4 + 1 && km >= t.km * 0.6 - 1);
    let res = await ask(way, false), tries = [res.err || 'km ' + round(res.km, 1)];
    if (!res.err && (!okKm(res.km) || res.bad.length)) { const b = await ask(way, true); tries.push(b.err || 'rumbo ' + round(b.km, 1)); res = better(res, b); }
    // Un punto pillado en la carretera de al lado (típico a mucha velocidad junto a una autovía) hace que la ruta
    // vaya y vuelva: se quita ese punto y se une el anterior con el siguiente
    for (let k = 0; k < 3 && !res.err && res.bad.length && way.length > 2; k++) {
      const drop = new Set();
      for (const i of res.bad) drop.add(res.bad.includes(i + 1) || i === 0 ? i + 1 : i + 1 < way.length - 1 ? i + 1 : i);
      drop.delete(0); drop.delete(way.length - 1);
      if (!drop.size) break;
      const w2 = way.filter((_, i) => !drop.has(i));
      const b = await ask(w2, false); tries.push(b.err || 'sin ' + drop.size + ' ' + round(b.km, 1));
      if (!b.err && better(res, b) === b) { res = b; way = w2; } else break;
    }
    if (!res.err && !okKm(res.km) && way.length > 3) {
      const slow = way.filter((p, i) => i === 0 || i === way.length - 1 || !(p[2] > 40));
      if (slow.length < way.length) { way = slow; res = await ask(way, false); tries.push(res.err || 'despacio ' + round(res.km, 1)); }
    }
    // Trayecto corto con la ruta más larga que el cuentakilómetros (p. ej. una vuelta que no diste): se prueba quitando
    // cada punto intermedio y se queda la que más se acerca a los km reales
    if (!res.err && t.km != null && t.km < 15 && res.km > t.km + 1.1 && way.length > 2) {
      let best = res, bw = way;
      for (let i = 1; i < way.length - 1 && i <= 8; i++) {
        const w2 = way.filter((_, j) => j !== i);
        const b = await ask(w2, false); tries.push(b.err || 'sin punto ' + i + ' ' + round(b.km, 1));
        if (!b.err && Math.abs(b.km - t.km) < Math.abs(best.km - t.km) && b.bad.length <= best.bad.length) { best = b; bw = w2; }
      }
      res = best; way = bw;
    }
    if (res.err) { await routeErr(env, t.id, tries.join(' / ')); return null; }
    if (!okKm(res.km)) { await routeErr(env, t.id, tries.join(' / ') + ' vs ' + t.km); return null; }
    const route = res.route, km = res.km;
    const legs = route.legs.map((lg, i) => {
      const c = [];
      for (const st of lg.steps || []) for (const q of (st.geometry && st.geometry.coordinates) || []) {
        const pt = [round(q[1], 5), round(q[0], 5)];
        const l = c[c.length - 1];
        if (!l || l[0] !== pt[0] || l[1] !== pt[1]) c.push(pt);
      }
      if (!c.length) c.push([way[i][0], way[i][1]], [way[i + 1][0], way[i + 1][1]]);
      // velocidad del tramo: la media de sus dos extremos (si el coche la mandó)
      const s0 = way[i][2], s1 = way[i + 1][2];
      return { s: s0 == null && s1 == null ? null : Math.round(((s0 || 0) + (s1 || 0)) / ((s0 != null) + (s1 != null))), c };
    });
    const path = { sparse: sparseTrip(pts), km: round(km, 1), legs };
    await env.DB.prepare('UPDATE trips SET path = ? WHERE id = ?').bind(JSON.stringify(path), t.id).run();
    // Trayectos cortos: el cuentakilómetros va de 1 en 1 km, la ruta da los km con decimales
    if (t.km != null && t.km < 10 && Math.abs(km - t.km) <= 1.2 && t.duration_s > 0)
      await env.DB.prepare('UPDATE trips SET km = ?, avg_speed = ? WHERE id = ?').bind(round(km, 1), Math.round(km / (t.duration_s / 3600)), t.id).run();
    return path;
  } catch (e) { await routeErr(env, t.id, String(e && e.message || e)); return null; }
}
async function routeErr(env, id, msg) {
  console.error('ruta', id, msg);
  try { await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('route_err', ?)").bind(JSON.stringify({ id, msg, at: Date.now() })).run(); } catch (e) {}
}

const r2 = v => v == null ? null : Math.round(v * 100) / 100;
// Relación km/h por cada 1.000 rpm de cada marcha (Fiesta ST Mk8, aprox.): sirve para deducir la marcha,
// porque en cambio manual Ford no la manda.
let GEAR_KMH_PER_1000 = [7.6, 13.4, 20.3, 27.0, 33.6, 40.6]; // se afinan solas con tus datos (calibrateGears)
let GEAR_FIRST = 1;        // número de la marcha más corta que se ha visto (si nunca vas en 1ª a más de 12 km/h, empieza en 2ª)
let CAR_MODEL = '', CAR_LABEL = 'Tu coche';
let CAR_HP = 0, CAR_NM = 0, CAR_KG = 0;
let FM = null;   // consumo aprendido de tus depósitos (arranque en frío, ciudad, autovía)   // potencia y par de banco y peso (Ajustes → Tu coche)
const isFiesta = () => /fiesta/i.test(CAR_MODEL);
function gearFrom(speed, rpm) {
  if (!speed || speed < 8 || !rpm || rpm < 1100 || !GEAR_KMH_PER_1000.length) return null;
  const r = speed / (rpm / 1000);
  let best = null, err = 1e9;
  GEAR_KMH_PER_1000.forEach((g, i) => { const e = Math.abs(r - g) / g; if (e < err) { err = e; best = i + GEAR_FIRST; } });
  return err < 0.12 ? best : null; // embrague pisado o punto muerto: sin marcha
}

// Afina las relaciones de cambio con las lecturas reales (velocidad/rpm estables en cada marcha)
async function calibrateGears(env) {
  const { results } = await env.DB.prepare("SELECT data FROM snapshots WHERE ts > ? ORDER BY ts").bind(Date.now() - 60 * 86400e3).all();
  if (!isFiesta()) return learnGears(env, results);
  const buckets = GEAR_KMH_PER_1000.map(() => []);
  for (const r of results) {
    let c; try { c = JSON.parse(r.data); } catch (e) { continue; }
    if (!(c.speed_kmh >= 10 && c.rpm >= 1300 && !(c.brake_pct > 0))) continue;
    const ratio = c.speed_kmh / (c.rpm / 1000);
    const g = gearFrom(c.speed_kmh, c.rpm);
    if (g) buckets[g - 1].push(ratio);
  }
  const next = GEAR_KMH_PER_1000.map((v, i) => {
    const b = buckets[i].sort((x, y) => x - y);
    return b.length >= 4 ? round(b[Math.floor(b.length / 2)], 2) : v;
  });
  if (next.every((v, i) => i === 0 || v > next[i - 1])) {
    GEAR_KMH_PER_1000 = next;
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('gear_ratios', ?)").bind(JSON.stringify(next)).run();
  }
  return { ratios: GEAR_KMH_PER_1000, samples: buckets.map(b => b.length) };
}

// Cualquier coche: busca los grupos de velocidad/rpm que más se repiten (cada grupo es una marcha)
async function learnGears(env, results) {
  const rs = [];
  for (const r of results) {
    let c; try { c = JSON.parse(r.data); } catch (e) { continue; }
    if (c.speed_kmh >= 10 && c.rpm >= 1300 && !(c.brake_pct > 0)) rs.push(c.speed_kmh / (c.rpm / 1000));
  }
  if (rs.length < 40) return { ratios: GEAR_KMH_PER_1000, first: GEAR_FIRST, samples: rs.length, learning: true };
  rs.sort((a, b) => a - b);
  // Grupos de lecturas pegadas (menos de un 4 % entre una y la siguiente); los de muy pocas lecturas son cambios de marcha o embrague
  let groups = [], g = [rs[0]];
  for (let i = 1; i < rs.length; i++) { if (rs[i] > rs[i - 1] * 1.04) { groups.push(g); g = []; } g.push(rs[i]); }
  groups.push(g);
  const minN = Math.max(4, Math.round(rs.length * 0.02));
  let med = groups.filter(x => x.length >= minN).map(x => x[Math.floor(x.length / 2)]);
  // Dos grupos a menos de un 10 % son la misma marcha
  med = med.reduce((a, m) => { if (a.length && m < a[a.length - 1] * 1.1) a[a.length - 1] = (a[a.length - 1] + m) / 2; else a.push(m); return a; }, []);
  if (med.length < 4 || med.length > 8) return { ratios: GEAR_KMH_PER_1000, first: GEAR_FIRST, samples: rs.length, learning: true };
  const first = med[0] >= 11 ? 2 : 1; // la 1ª suele dar menos de 10 km/h cada 1.000 rpm
  GEAR_KMH_PER_1000 = med.map(x => round(x, 2)); GEAR_FIRST = first;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('gear_ratios', ?)").bind(JSON.stringify({ r: GEAR_KMH_PER_1000, first, n: rs.length })).run();
  return { ratios: GEAR_KMH_PER_1000, first, samples: rs.length };
}

// Tipo de vía por km recorridos: la velocidad media entre dos puntos seguidos del GPS (no la instantánea,
// que en un semáforo o un adelantamiento engaña). Ciudad < 50 km/h, carretera 50-90, autovía > 90.
function roadMix(t) {
  let pts = []; try { pts = JSON.parse(t.points || '[]'); } catch (e) {}
  const km = { city: 0, road: 0, hw: 0 };
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i][3] - pts[i - 1][3]) / 3600e3;
    if (!(dt > 0) || dt > 0.25) continue;
    const d = distKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) * 1.1; // las carreteras no van en línea recta
    const v = d / dt;
    km[v < 50 ? 'city' : v <= 90 ? 'road' : 'hw'] += d;
  }
  const tot = km.city + km.road + km.hw;
  if (tot < 1) return { highway_pct: null, city_pct: null, road_pct: null };
  const pc = x => Math.round(x / tot * 100);
  return { highway_pct: pc(km.hw), road_pct: pc(km.road), city_pct: 100 - pc(km.hw) - pc(km.road) };
}

// Lecturas del coche durante el trayecto (una por cada dato nuevo que mandó)
// Curva aproximada de un motor turbo a partir de los datos de banco: el par sube hasta el máximo hacia 2.500 rpm,
// se mantiene hasta que la potencia llega a su tope y desde ahí la potencia queda plana (cae un poco pasado 6.300).
function engineTorqueAt(rpm) {
  if (!CAR_HP || !CAR_NM || !rpm) return null;
  const kwMax = CAR_HP / 1.3596;
  let tq = rpm < 1500 ? CAR_NM * 0.55 * Math.max(0.5, rpm / 1500) : rpm < 2500 ? CAR_NM * (0.55 + 0.45 * (rpm - 1500) / 1000) : Math.min(CAR_NM, kwMax * 9549 / rpm);
  if (rpm > 6300) tq *= Math.max(0.6, 1 - (rpm - 6300) / 3000);
  return tq;
}
function modelCurve() {
  if (!CAR_HP || !CAR_NM) return null;
  const pts = [];
  for (let r = 1000; r <= 6750; r += 250) { const tq = engineTorqueAt(r); pts.push({ rpm: r, tq: Math.round(tq), cv: Math.round(tq * r / 9549 * 1.3596) }); }
  return pts;
}
// Potencia que se estaba usando (estimada): par que da el motor a esas vueltas × lo pisado que va el acelerador.
// El dato de par que manda Ford no se usa: no cuadra con las vueltas ni con el pedal.
function powerKw(c) {
  if (!CAR_HP || !CAR_NM || !c.rpm || c.rpm < 800 || !(c.speed_kmh > 0)) return null;
  const pedal = Math.max(0, Math.min(100, c.throttle_pct || 0)) / 100;
  if (pedal < 0.03) return 0;   // pie levantado: retención, no empuja
  return Math.round(engineTorqueAt(c.rpm) * pedal * c.rpm / 9549);
}
async function tripSeries(env, t) {
  const { results } = await env.DB.prepare('SELECT data FROM snapshots WHERE ts BETWEEN ? AND ? ORDER BY ts')
    .bind(t.start_ts - 60e3, t.end_ts + 300e3).all();
  const seen = new Set(), series = [];
  for (const r of results) {
    let c; try { c = JSON.parse(r.data); } catch (e) { continue; }
    const k = c.data_ts || c.ts;
    if (seen.has(k) || k < t.start_ts - 60e3 || k > t.end_ts + 60e3) continue;
    seen.add(k);
    const ty = c.tyres || {};
    series.push({ ts: k, spd: c.speed_kmh || 0, rpm: c.rpm || 0, temp: c.oil_c ?? c.coolant_c ?? null, fuel: c.fuel_pct, bat: c.battery_v,
      thr: c.throttle_pct || 0, brake: c.brake_pct || 0, gear: gearFrom(c.speed_kmh, c.rpm), tqf: c.torque_nm ?? null, kw: powerKw(c),
      tf: ty.fl != null && ty.fr != null ? r2((ty.fl + ty.fr) / 2) : null, tr: ty.rl != null && ty.rr != null ? r2((ty.rl + ty.rr) / 2) : null });
  }
  const moving = series.filter(p => p.spd > 0);
  const stats = series.length > 3 ? {
    ...roadMix(t),
    cruise_rpm: (() => { const h = series.filter(p => p.spd >= 110 && p.spd <= 125); return h.length ? Math.round(h.reduce((a, p) => a + p.rpm, 0) / h.length) : null; })(),
    warm_min: (() => { const w = series.find(p => p.temp != null && p.temp >= OIL_WARM); return w ? Math.max(0, Math.round((w.ts - t.start_ts) / 60e3)) : null; })(),
    tyre_rise: (() => { const a = series.find(p => p.tf != null), b = [...series].reverse().find(p => p.tf != null); return a && b ? { front: r2(b.tf - a.tf), rear: r2(b.tr - a.tr), from: [a.tf, a.tr], to: [b.tf, b.tr] } : null; })(),
    alternator_v: (() => { const v = series.filter(p => p.rpm > 1500 && p.bat).map(p => p.bat); return v.length ? r2(v.reduce((a, b) => a + b, 0) / v.length) : null; })(),
    gears: (() => { const g = {}; for (const p of series) if (p.gear) g[p.gear] = (g[p.gear] || 0) + 1; return g; })(),
    max_kw: (() => { const v = series.filter(p => p.kw != null).map(p => p.kw); return v.length ? Math.max(...v) : null; })(),
    max_cv_pct: (() => { const v = series.filter(p => p.kw != null).map(p => p.kw); return v.length && CAR_HP ? Math.round(Math.max(...v) * 1.3596 / CAR_HP * 100) : null; })(),
    avg_kw: (() => { const v = series.filter(p => p.kw != null && p.spd > 0); return v.length ? Math.round(v.reduce((a, p) => a + p.kw, 0) / v.length) : null; })(),
    cold_revs: (() => { const c = series.filter(p => p.temp != null && p.temp < 70 && p.rpm > 3000); return c.length ? { rpm: Math.max(...c.map(p => p.rpm)), temp: Math.min(...c.map(p => p.temp)) } : null; })()
  } : null;
  return { series, stats };
}

const hhmm = ts => new Date(ts + tzOff(ts)).toISOString().slice(11, 16);

// Precio por litro para un momento dado: último repostaje con precio antes de esa fecha,
// si no el más reciente, si no la media de gasolineras cercanas, si no 1,70 €/L.
async function priceFinder(env) {
  const { results } = await env.DB.prepare('SELECT ts, COALESCE(price_l, price_total / litres) AS pl FROM refuels WHERE price_l > 0 OR (price_total > 0 AND litres > 0) ORDER BY ts').all();
  let fallback = 1.70;
  const fc = await env.DB.prepare("SELECT v FROM kv WHERE k LIKE 'fuel_cache_%' LIMIT 1").first();
  if (fc) {
    const key = 'p' + (env.FUEL_TYPE || '98');
    const ps = JSON.parse(fc.v).list.map(s => s[key]).filter(Boolean);
    if (ps.length) fallback = ps.reduce((a, b) => a + b, 0) / ps.length;
  }
  return ts => {
    let p = null;
    for (const r of results) { if (r.ts <= ts) p = r.pl; else break; }
    return p ?? (results.length ? results[results.length - 1].pl : fallback);
  };
}

// ---------- Vigilancia y aparcamiento ----------

function tripCircuit(t, pts, c) {
  const inside = pts.map(p => circuitAt({ lat: p[0], lon: p[1] }));
  const hits = inside.filter(Boolean);
  const manual = !!(t.track || c.track) && !(c.track && c.track.auto);
  if (!hits.length || hits.length / pts.length < CIRCUIT_MIN_SHARE) return { track: manual, circuit: null };
  const zones = [...new Set(hits.map(h => h.id))];
  const counts = {};
  for (const h of hits) counts[h.name] = (counts[h.name] || 0) + 1;
  const main = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  return { track: true, circuit: sessionName(zones, main) };
}

async function saveCustom(env) {
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('custom_circuits', ?)").bind(JSON.stringify(CUSTOM_CIRCUITS)).run();
  await env.DB.prepare("DELETE FROM kv WHERE k = 'live_cache'").run();
  return { custom: CUSTOM_CIRCUITS };
}

// Guarda la ubicación actual del coche como circuito (para los que no están en la lista).
async function addCustomCircuit(env, b) {
  const car = await readCar(env);
  if (!car.location) return { error: 'No hay ubicación del coche' };
  const name = String(b.name || '').trim().slice(0, 40) || 'Circuito';
  const r = Math.min(3, Math.max(0.5, Number(b.r) || 1.2));
  CUSTOM_CIRCUITS = CUSTOM_CIRCUITS.filter(c => distKm(c.lat, c.lon, car.location.lat, car.location.lon) > 0.5);
  CUSTOM_CIRCUITS.push({ id: 'custom-' + Date.now(), name, lat: round(car.location.lat, 5), lon: round(car.location.lon, 5), r });
  return saveCustom(env);
}

async function delCustomCircuit(env, id) {
  CUSTOM_CIRCUITS = CUSTOM_CIRCUITS.filter(c => c.id !== id);
  return saveCustom(env);
}

// ---------- Historial de precio de tu gasolinera ----------
async function favPriceDaily(env) {
  const type = await userFuelType(env);
  const fav = await favStation(env, type);
  if (!fav || fav.missing) return;
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_prices'").first();
  const hist = row ? JSON.parse(row.v) : [];
  const d = new Date(Date.now() + tzOff(Date.now())).toISOString().slice(0, 10);
  if (!hist.length || hist[hist.length - 1].d !== d) hist.push({ d, p95: fav.p95 ?? null, p98: fav.p98 ?? null });
  while (hist.length > 180) hist.shift();
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_prices', ?)").bind(JSON.stringify(hist)).run();
  const al = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_alert'").first();
  const limit = al ? Number(al.v) : null;
  const p = fav['p' + type];
  const prev = hist.length > 1 ? hist[hist.length - 2]['p' + type] : null;
  if (limit && p && p <= limit && !(prev && prev <= limit)) {
    await sendPushAll(env, { title: '⛽ Gasolina barata', body: `${fav.name} ${titleCase(fav.town)}: la ${type} a ${fmt(p, 3)} €/L (tu aviso: ${fmt(limit, 3)}).`, url: '#datos', tag: 'fav_price' });
  }
}

async function favPrices(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_prices'").first();
  const al = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_alert'").first();
  return { history: row ? JSON.parse(row.v) : [], alert: al ? Number(al.v) : null };
}

async function setFavAlert(env, b) {
  const v = parseFloat(String(b.limit ?? '').replace(',', '.'));
  if (v > 0.5 && v < 4) await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_alert', ?)").bind(String(v)).run();
  else await env.DB.prepare("DELETE FROM kv WHERE k = 'fav_alert'").run();
  return favPrices(env);
}

// ---------- Pinchazo lento: presiones en frío de cada mañana ----------
async function slowPuncture(env, day) {
  const st = await loadState(env);
  if (st.trip) return;
  const last = await env.DB.prepare('SELECT data FROM snapshots ORDER BY ts DESC LIMIT 1').first();
  if (!last) return;
  const c = JSON.parse(last.data);
  if (!c.tyres || c.track) return;
  // Solo cuenta como "en frío" si lleva al menos 3 h parado
  if (!st.parked || Date.now() - st.parked.ts < 3 * 3600e3) return;
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'cold_tyres'").first();
  const prevHist = row ? JSON.parse(row.v) : [];
  if (prevHist.some(h => h.d === day && h.src === 'arranque')) return;
  const hist = prevHist.filter(h => h.d !== day);
  hist.push({ d: day, ts: Date.now(), ...c.tyres });
  while (hist.length > 30) hist.shift();
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('cold_tyres', ?)").bind(JSON.stringify(hist)).run();
  if (hist.length < 4) return;
  const a = hist[hist.length - 4], b = hist[hist.length - 1];
  const keys = ['fl', 'fr', 'rl', 'rr'].filter(k => a[k] != null && b[k] != null);
  const drop = Object.fromEntries(keys.map(k => [k, a[k] - b[k]]));
  for (const k of keys) {
    const others = keys.filter(x => x !== k).map(x => drop[x]);
    const avgOthers = others.reduce((s, v) => s + v, 0) / (others.length || 1);
    // Pierde 0,1 bar más que las demás en 3 días (las demás bajan igual por el frío)
    if (drop[k] - avgOthers >= 0.1 && drop[k] >= 0.1) {
      await sendPushAll(env, { title: '🛞 Posible pinchazo lento', body: `La rueda ${TYRE_NAMES[k] || k} ha bajado ${fmt(drop[k], 2)} bar en 3 días (en frío), más que las otras. Revísala.`, url: '#estado', tag: 'slow_' + k });
      break;
    }
  }
}

// ---------- Batería y trayectos cortos ----------
async function shortTripsBattery(env, day) {
  const since = Date.now() - 5 * 86400e3;
  const { results } = await env.DB.prepare('SELECT km, duration_s FROM trips WHERE start_ts >= ?').bind(since).all();
  if (results.length < 4 || results.some(t => t.km >= 25 || t.duration_s >= 25 * 60)) return;
  const b = await getBattery(env, 7);
  const days = (b.days || []).filter(d => d.min != null);
  if (days.length < 3) return;
  const lastMin = days[days.length - 1].min, firstMin = days[0].min;
  if (!(lastMin < 12.4 && lastMin < firstMin)) return;
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'short_trips_warn'").first();
  if (row && Date.now() - Number(row.v) < 5 * 86400e3) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('short_trips_warn', ?)").bind(String(Date.now())).run();
  await sendPushAll(env, { title: 'Batería y trayectos cortos', body: `${results.length} trayectos cortos en 5 días y la batería va bajando (${fmt(lastMin, 2)} V en reposo). Un trayecto de 30–40 min por autovía la recargaría.`, url: '#datos', tag: 'short_trips' });
}

// ---------- Gastos del coche ----------
const EXPENSE_CATS = ['Taller', 'Neumáticos', 'Seguro', 'ITV', 'Impuesto', 'Circuito', 'Peajes', 'Lavado', 'Piezas', 'Otros'];

async function rawExpenses(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'expenses'").first();
  return row ? JSON.parse(row.v) : [];
}

async function saveExpense(env, b) {
  let list = await rawExpenses(env);
  if (b.delete) list = list.filter(e => e.id !== b.delete);
  else {
    const eur = Number(String(b.eur ?? '').replace(',', '.'));
    if (!(eur > 0 && eur < 100000)) throw httpError('El importe no es válido', 400);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : new Date().toISOString().slice(0, 10);
    const cat = EXPENSE_CATS.includes(b.cat) ? b.cat : 'Otros';
    const item = { id: b.id || 'e' + Date.now(), date, cat, desc: String(b.desc || '').trim().slice(0, 80), eur: round(eur, 2) };
    const i = list.findIndex(e => e.id === item.id);
    if (i >= 0) list[i] = item; else list.push(item);
  }
  list.sort((a, c) => c.date.localeCompare(a.date));
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('expenses', ?)").bind(JSON.stringify(list)).run();
  return listExpenses(env, b.year);
}

async function listExpenses(env, year) {
  const y = Number(year) || new Date().getFullYear();
  const from = Date.UTC(y, 0, 1) - 3600e3, to = Date.UTC(y + 1, 0, 1) - 3600e3;
  const items = (await rawExpenses(env)).filter(e => e.date.startsWith(String(y)));
  const { results: rf } = await env.DB.prepare('SELECT ts, price_total, litres, station FROM refuels WHERE ts >= ? AND ts < ? AND price_total > 0 ORDER BY ts DESC').bind(from, to).all();
  const fuel = round(rf.reduce((a, r) => a + r.price_total, 0), 2);
  const byCat = {};
  for (const e of items) byCat[e.cat] = round((byCat[e.cat] || 0) + e.eur, 2);
  if (fuel) byCat['Gasolina'] = fuel;
  const total = round(Object.values(byCat).reduce((a, v) => a + v, 0), 2);
  const o1 = await env.DB.prepare('SELECT MIN(odometer) AS a, MAX(odometer) AS b FROM snapshots WHERE ts >= ? AND ts < ? AND odometer IS NOT NULL').bind(from, to).first();
  const km = o1 && o1.a != null ? Math.round(o1.b - o1.a) : 0;
  const now = new Date(), months = y === now.getFullYear() ? now.getMonth() + now.getDate() / 31 : 12;
  return { year: y, cats: EXPENSE_CATS, items, refuels: rf, by_cat: byCat, total, km, eur_km: km > 50 ? round(total / km, 3) : null,
    eur_month: months >= 0.5 ? round(total / months, 2) : null,
    fuel_km: km > 50 && fuel ? round(fuel / km, 3) : null, other_km: km > 50 ? round((total - fuel) / km, 3) : null };
}

// ---------- Salud de la conexión con Ford ----------
async function fordHealth(env, err) {
  if (src(env) !== 'ford') return;
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'ford_health'").first();
  const h = row ? JSON.parse(row.v) : { failSince: null, alerted: false };
  if (!err) {
    if (h.alerted) await sendPushAll(env, { title: 'Ford conectado de nuevo', body: 'Vuelven a llegar los datos del coche.', url: '#estado', tag: 'ford_down' });
    if (h.failSince) await env.DB.prepare("DELETE FROM kv WHERE k = 'ford_health'").run();
    return;
  }
  h.failSince = h.failSince || Date.now();
  h.last = String(err && err.message || err).slice(0, 200);
  if (!h.alerted && Date.now() - h.failSince > 3600e3) {
    h.alerted = true;
    await sendPushAll(env, { title: '⚠️ Sin conexión con Ford', urgent: true, url: '#ajustes', tag: 'ford_down',
      body: 'Llevo más de una hora sin poder leer el coche (puede que haya caducado el acceso o cambiaste la contraseña de FordPass). Ajustes → Conexión con Ford para ver cómo reconectar.' });
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('ford_health', ?)").bind(JSON.stringify(h)).run();
}

// ---------- Copia de seguridad semanal (en un almacén aparte de la base de datos) ----------
async function weeklyBackup(env, when) {
  if (!env.BACKUPS) return;
  const local = new Date(when + tzOff(when));
  if (local.getUTCDay() !== 0 || local.getUTCHours() !== 4 || local.getUTCMinutes() !== 0) return; // domingos a las 4:00
  const data = JSON.stringify(await exportAll(env));
  const key = 'copia-' + local.toISOString().slice(0, 10);
  await env.BACKUPS.put(key, data, { metadata: { bytes: data.length, at: Date.now() } });
  const { keys } = await env.BACKUPS.list({ prefix: 'copia-' });
  const old = keys.map(k => k.name).sort().slice(0, -12); // se quedan las 12 últimas (3 meses)
  for (const k of old) await env.BACKUPS.delete(k);
}

async function listBackups(env) {
  if (!env.BACKUPS) return { backups: [] };
  const { keys } = await env.BACKUPS.list({ prefix: 'copia-' });
  return { backups: keys.map(k => ({ name: k.name, bytes: k.metadata && k.metadata.bytes, at: k.metadata && k.metadata.at })).sort((a, b) => b.name.localeCompare(a.name)) };
}

async function getBackup(env, name) {
  if (!env.BACKUPS || !/^copia-\d{4}-\d{2}-\d{2}$/.test(name)) throw httpError('Copia no encontrada', 404);
  const v = await env.BACKUPS.get(name);
  if (!v) throw httpError('Copia no encontrada', 404);
  return JSON.parse(v);
}

// ---------- Limpieza: lecturas de hace más de un año, una por día ----------
async function pruneOld(env) {
  const cutoff = Date.now() - 365 * 86400e3;
  await env.DB.prepare(`DELETE FROM snapshots WHERE ts < ? AND ts NOT IN (
    SELECT MIN(ts) FROM snapshots WHERE ts < ? GROUP BY date((ts + 3600000) / 1000, 'unixepoch'))`).bind(cutoff, cutoff).run();
}

// ---------- Lugares guardados (Casa, Trabajo…) ----------
async function getPlaces(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'places'").first();
  return row ? JSON.parse(row.v) : [];
}

// Radio de cada lugar aprendido de dónde aparcas de verdad (sin pisar al lugar de al lado; como mucho 300 m)
async function learnPlaceRadii(env) {
  const list = await getPlaces(env);
  if (!list.length) return null;
  const { results } = await env.DB.prepare('SELECT start_lat a, start_lon b, end_lat c, end_lon d FROM trips WHERE start_ts > ? AND COALESCE(track, 0) = 0').bind(Date.now() - 120 * 864e5).all();
  const pts = [];
  for (const t of results) { if (t.a != null) pts.push([t.a, t.b]); if (t.c != null) pts.push([t.c, t.d]); }
  for (const p of list) {
    const others = list.filter(o => o !== p).map(o => distKm(p.lat, p.lon, o.lat, o.lon));
    const cap = Math.min(0.3, others.length ? Math.min(...others) / 2 : 0.3);
    const mine = pts.map(q => [q, distKm(q[0], q[1], p.lat, p.lon)])
      .filter(([q, d]) => d < 0.4 && list.every(o => o === p || distKm(q[0], q[1], o.lat, o.lon) >= d)).map(x => x[1]).sort((x, y) => x - y);
    const rl = mine.length >= 3 ? Math.min(cap, mine[Math.min(mine.length - 1, Math.floor(mine.length * 0.9))] + 0.03) : 0;
    if (rl > (p.r || 0.4)) p.rl = round(rl, 3); else delete p.rl;
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('places', ?)").bind(JSON.stringify(list)).run();
  return list;
}
// Sitios donde aparcas a menudo y que no tienen nombre
async function placeSuggest(env) {
  const list = await getPlaces(env);
  const { results } = await env.DB.prepare('SELECT end_lat a, end_lon b, end_ts t FROM trips WHERE end_lat IS NOT NULL AND start_ts > ? AND COALESCE(track, 0) = 0 ORDER BY end_ts').bind(Date.now() - 90 * 864e5).all();
  const dis = (await kvJson(env, 'place_dismiss')) || [];
  const free = results.filter(x => list.every(p => distKm(x.a, x.b, p.lat, p.lon) > Math.max(p.r || 0.4, p.rl || 0) + 0.1));
  const cl = [];
  for (const x of free) {
    let c = cl.find(c => distKm(c.lat, c.lon, x.a, x.b) < 0.15);
    if (!c) { c = { lat: x.a, lon: x.b, n: 0, sa: 0, so: 0, last: 0 }; cl.push(c); }
    c.n++; c.sa += x.a; c.so += x.b; c.lat = c.sa / c.n; c.lon = c.so / c.n; c.last = Math.max(c.last, x.t);
  }
  const out = cl.filter(c => c.n >= 2 && !dis.some(d => distKm(d[0], d[1], c.lat, c.lon) < 0.15)).sort((a, b) => b.n - a.n || b.last - a.last).slice(0, 5)
    .map(c => ({ lat: round(c.lat, 5), lon: round(c.lon, 5), times: c.n, last: c.last }));
  for (const c of out) c.name = await geoName(env, c.lat, c.lon).catch(() => null);
  return { suggestions: out };
}
async function placeDismiss(env, b) {
  const dis = (await kvJson(env, 'place_dismiss')) || [];
  if (b && b.lat != null) dis.push([round(Number(b.lat), 5), round(Number(b.lon), 5)]);
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('place_dismiss', ?)").bind(JSON.stringify(dis.slice(-50))).run();
  return placeSuggest(env);
}

// ---------- Vuelta a casa: ¿llegas con la gasolina que llevas? ----------
async function homeTrip(env) {
  const places = await getPlaces(env);
  const home = places.find(p => /^casa$/i.test(p.name)) || places[0];
  if (!home) return { far: false };
  const ls = await env.DB.prepare("SELECT data FROM snapshots WHERE json_extract(data, '$.location.lat') IS NOT NULL ORDER BY ts DESC LIMIT 1").first();
  if (!ls) return { far: false };
  const c = JSON.parse(ls.data), lat = c.location.lat, lon = c.location.lon;
  if (distKm(lat, lon, home.lat, home.lon) < 100) return { far: false };
  const fs = await env.DB.prepare("SELECT fuel_pct, json_extract(data, '$.range_km') rk FROM snapshots WHERE fuel_pct IS NOT NULL ORDER BY ts DESC LIMIT 1").first();
  if (!fs) return { far: true, home: home.name };
  const ffr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_factor'").first();
  const ff = ffr ? Number(ffr.v) || 1 : 1;
  const left = fs.fuel_pct / 100 * TANK_L * ff;
  const q = await env.DB.prepare('SELECT SUM(fuel_used_l) l, SUM(km) km FROM trips WHERE km >= 40 AND COALESCE(track, 0) = 0 AND fuel_used_l > 0 AND start_ts > ?').bind(Date.now() - 120 * 864e5).first();
  const l100 = q && q.km > 150 ? q.l / q.km * 100 : 7.5;
  // Ruta por carretera hasta casa (se guarda por sitio para no preguntar cada vez)
  const key = lat.toFixed(2) + ',' + lon.toFixed(2) + '>' + home.name;
  let rt = await kvJson(env, 'home_route');
  if (!rt || rt.key !== key) {
    const url = `https://router.project-osrm.org/route/v1/driving/${lon.toFixed(5)},${lat.toFixed(5)};${home.lon.toFixed(5)},${home.lat.toFixed(5)}?overview=simplified&geometries=geojson`;
    const res = await fetch(url, { headers: { 'user-agent': 'fiesta-st-garaje (uso personal)' } });
    const j = res.ok ? await res.json() : null, route = j && j.routes && j.routes[0];
    if (!route) return { far: true, home: home.name, error: 'No se pudo calcular la ruta' };
    rt = { key, km: round(route.distance / 1000, 0), h: round(route.duration / 3600, 1), c: route.geometry.coordinates.map(q => [round(q[1], 4), round(q[0], 4)]) };
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('home_route', ?)").bind(JSON.stringify(rt)).run();
  }
  const range = Math.round(left / l100 * 100), RESERVE = 50;
  let since = null;
  try { const os = (await outings(env)).outings; const lt = await env.DB.prepare('SELECT id FROM trips ORDER BY start_ts DESC LIMIT 1').first(); const og = os.find(x => lt && (x.ids || []).includes(lt.id)); if (og) since = og.start_ts; } catch (e) {}
  const o = { far: true, home: home.name, road_km: rt.km, hours: rt.h, fuel_pct: Math.round(fs.fuel_pct), left_l: round(left, 1), l100: round(l100, 1),
    range_km: range, car_range_km: fs.rk != null ? Math.round(fs.rk) : null, key, since };
  if (range - RESERVE >= rt.km) { o.ok = true; o.arrive_pct = Math.max(0, Math.round((left - rt.km * l100 / 100) / (TANK_L * ff) * 100)); return o; }
  o.ok = false; o.short_km = Math.round(rt.km - (range - RESERVE));
  const stop = Math.max(0, range - RESERVE - 10);
  let acc = 0, at = rt.c[0];
  for (let i = 1; i < rt.c.length; i++) { acc += distKm(rt.c[i - 1][0], rt.c[i - 1][1], rt.c[i][0], rt.c[i][1]); at = rt.c[i]; if (acc >= stop) break; }
  o.stop_by_km = Math.round(stop);
  o.stop_town = stop > 5 ? await geoTown(env, at[0], at[1]).catch(() => null) : null;
  o.litres_needed = Math.ceil(rt.km * l100 / 100 + 5 - left);
  // Gasolinera más barata a menos de 2 km de la ruta, en los últimos 80 km antes de quedarte justo
  try {
    const type = await userFuelType(env);
    const win = []; let a2 = 0;
    for (let i = 1; i < rt.c.length; i++) { a2 += distKm(rt.c[i - 1][0], rt.c[i - 1][1], rt.c[i][0], rt.c[i][1]); if (a2 >= stop - 80 && a2 <= stop + 5) win.push([...rt.c[i], a2]); }
    // puntos intermedios cada ~5 km para no saltarse gasolineras entre dos vértices de la ruta
    const dense = [];
    for (let i = 1; i < win.length; i++) { const [la0, lo0] = win[i - 1], [la1, lo1, k1] = win[i]; const n = Math.max(1, Math.ceil(distKm(la0, lo0, la1, lo1) / 5)); for (let j = 1; j <= n; j++) dense.push([la0 + (la1 - la0) * j / n, lo0 + (lo1 - lo0) * j / n, k1]); }
    if (win.length) dense.unshift(win[0]);
    if (dense.length) {
      const { list } = await fuelStationsNear(env, at[0], at[1]);
      let best = null;
      for (const st of list) {
        const pr = st['p' + type]; if (!pr) continue;
        let md = 9, kk = 0; for (const q of dense) { const d = distKm(st.lat, st.lon, q[0], q[1]); if (d < md) { md = d; kk = q[2]; } }
        if (md <= 2 && (!best || pr < best.price)) best = { name: titleCase(st.name || ''), town: titleCase(st.town || ''), price: pr, km_along: Math.round(kk), off_km: round(md, 1), type };
      }
      o.station = best;
    }
  } catch (e) { /* sin precios */ }
  return o;
}
async function homeTripPush(env) {
  const st = await loadState(env);
  if (st.trip || !st.parked || Date.now() - st.parked.ts < 20 * 60e3) return;
  const o = await homeTrip(env);
  if (!o.far || o.ok !== false) return;
  // Un aviso por escapada; otro solo si desde entonces la gasolina ha bajado 20 puntos más
  const prev = await kvJson(env, 'home_push');
  const sess = o.since || o.key;
  if (prev && prev.sess === sess && !(prev.pct - o.fuel_pct >= 20)) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('home_push', ?)").bind(JSON.stringify({ sess, pct: o.fuel_pct, at: Date.now() })).run();
  await sendPushAll(env, { title: '⛽ Para volver a ' + o.home.toLowerCase(), url: '#estado', tag: 'home_trip',
    body: `Son ${fmt(o.road_km)} km y te da para unos ${fmt(o.range_km)}. Reposta en los primeros ${fmt(o.stop_by_km)} km${o.stop_town ? ` (antes de ${o.stop_town})` : ''}: con ${fmt(o.litres_needed)} L llegas con margen.` +
      (o.station ? ` La más barata por ahí: ${o.station.name} a ${fmt(o.station.price, 3)} €/L.` : '') });
}

async function savePlace(env, b) {
  let list = await getPlaces(env);
  const name = String(b.name || '').trim().slice(0, 30);
  if (b.delete) list = list.filter(p => p.name !== b.delete);
  else {
    if (!name) throw httpError('Ponle un nombre', 400);
    let lat = Number(b.lat), lon = Number(b.lon);
    if (isNaN(lat) || isNaN(lon)) { const c = await readCar(env); if (!c.location) throw httpError('No hay ubicación del coche', 400); lat = c.location.lat; lon = c.location.lon; }
    list = list.filter(p => p.name.toLowerCase() !== name.toLowerCase());
    list.push({ name, lat: round(lat, 5), lon: round(lon, 5), r: 0.4 });
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('places', ?)").bind(JSON.stringify(list)).run();
  return { places: list };
}

// ---------- Escapadas: trayectos seguidos lejos de tus sitios de siempre ----------
const FAR_KM = 40;
async function outings(env, id) {
  const { results } = await env.DB.prepare('SELECT id, start_ts, end_ts, km, duration_s, fuel_used_l, max_speed, points, path, elev, track, circuit, start_odo, end_odo FROM trips ORDER BY start_ts').all();
  let homes = await getPlaces(env);
  if (!homes.length) { // sin lugares guardados: el sitio donde más veces aparcas
    const c = {};
    for (const t of results) { const p = JSON.parse(t.points || '[]').pop(); if (p) { const k = p[0].toFixed(2) + ',' + p[1].toFixed(2); c[k] = (c[k] || 0) + 1; } }
    const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
    if (top) { const [la, lo] = top[0].split(',').map(Number); homes = [{ lat: la, lon: lo }]; }
  }
  if (!homes.length) return { outings: [] };
  const away = (la, lo) => Math.min(...homes.map(h => distKm(la, lo, h.lat, h.lon)));
  const price = await priceFinder(env);
  const groups = [];
  let cur = null;
  // Un trayecto corto pegado a la escapada (menos de 3 h entre medias y sin pasar por casa) también es parte de ella:
  // p. ej. salir de casa, parar a recoger a alguien y luego hacer el viaje largo.
  const LINK_MS = 3 * 3600e3, atHome = q => q && away(q[0], q[1]) < 1;
  const used = new Set();
  for (let i = 0; i < results.length; i++) {
    const t = results[i];
    const pts = JSON.parse(t.points || '[]');
    let far = 0, farPt = null;
    for (const q of pts) { const d = away(q[0], q[1]); if (d > far) { far = d; farPt = q; } }
    if (far < FAR_KM) {
      if (cur && t.start_ts - cur.end_ts < LINK_MS && !atHome(pts[0])) { cur.trips.push({ ...t, pts }); cur.end_ts = t.end_ts; used.add(t.id); if (atHome(pts[pts.length - 1])) cur = null; continue; }
      // Al volver: mover el coche de casa al aparcamiento (o al revés) justo después también es parte de la escapada
      if (cur && t.start_ts - cur.end_ts < 3600e3 && t.km < 3 && atHome(pts[0]) && atHome(pts[pts.length - 1])) { cur.trips.push({ ...t, pts }); cur.end_ts = t.end_ts; used.add(t.id); cur = null; continue; }
      cur = null; continue;
    }
    // Si el coche se quedó aparcado lejos de casa y vuelve a salir desde allí, sigue siendo la misma escapada aunque pasen días
    const last = groups.length ? groups[groups.length - 1] : null, lt = last && last.trips[last.trips.length - 1];
    const lp = lt && lt.pts.length ? lt.pts[lt.pts.length - 1] : null;
    if (lt && (!cur || t.start_ts - cur.end_ts > 30 * 3600e3) && i > 0 && results[i - 1].id === lt.id && lp && pts.length && away(lp[0], lp[1]) >= FAR_KM && away(pts[0][0], pts[0][1]) >= FAR_KM
      && (distKm(lp[0], lp[1], pts[0][0], pts[0][1]) < 1
        // o salió de otro sitio de la misma zona, y entre medias el cuentakilómetros no da para haber ido a casa y volver
        || (lt.end_odo != null && t.start_odo != null && t.start_odo - lt.end_odo < 2 * away(lp[0], lp[1]) && distKm(lp[0], lp[1], pts[0][0], pts[0][1]) < Math.max(5, (t.start_odo - lt.end_odo) + 2)))) { cur = last; cur.end_ts = t.start_ts; }
    if (!cur || t.start_ts - cur.end_ts > 30 * 3600e3) {
      cur = { trips: [], far: 0 }; groups.push(cur);
      // trayectos cortos justo antes (sin haber vuelto a casa)
      let nextStart = t.start_ts;
      for (let j = i - 1; j >= 0; j--) {
        const pv = results[j]; if (used.has(pv.id)) break;
        const pp = JSON.parse(pv.points || '[]');
        if (!pp.length || nextStart - pv.end_ts > LINK_MS || atHome(pp[pp.length - 1])) break;
        cur.trips.unshift({ ...pv, pts: pp }); used.add(pv.id); nextStart = pv.start_ts;
        if (atHome(pp[0])) break;
      }
    }
    used.add(t.id);
    cur.trips.push({ ...t, pts });
    cur.end_ts = t.end_ts;
    if (far > cur.far) { cur.far = far; cur.farPt = farPt; }
  }
  const out = [];
  for (const g of groups) {
    const km = g.trips.reduce((a, t) => a + (t.km || 0), 0);
    if (km < 80) continue;
    const first = g.trips[0], last = g.trips[g.trips.length - 1];
    const fuel = g.trips.reduce((a, t) => a + (t.fuel_used_l || 0), 0);
    const cost = g.trips.reduce((a, t) => a + (t.fuel_used_l || 0) * price(t.start_ts), 0);
    let maxAlt = null, up = 0;
    for (const t of g.trips) { try { const e = t.elev ? JSON.parse(t.elev) : null; if (e && !e.none) { maxAlt = Math.max(maxAlt ?? -1e9, e.max); up += e.up; } } catch (e) {} }
    const place = g.farPt ? await geoName(env, g.farPt[0], g.farPt[1]).catch(() => null) : null;
    const town = g.farPt ? await geoTown(env, g.farPt[0], g.farPt[1]) : null;
    const o = { id: first.id, start_ts: first.start_ts, end_ts: last.end_ts, trips: g.trips.length, km: round(km, 0),
      drive_s: g.trips.reduce((a, t) => a + (t.duration_s || 0), 0), fuel_l: round(fuel, 1), cost_eur: round(cost, 2),
      l100: km ? round(fuel / km * 100, 1) : null, far_km: Math.round(g.far), place, town, max_alt: maxAlt, up: maxAlt != null ? up : null,
      top_speed: Math.max(...g.trips.map(t => t.max_speed || 0)) || null, ids: g.trips.map(t => t.id) };
    // Km que marca el cuentakilómetros entre el primer y el último trayecto y que no salen en ningún trayecto (el coche no mandó datos)
    { const f = g.trips[0], l = g.trips[g.trips.length - 1];
      if (f.start_odo != null && l.end_odo != null) { const miss = Math.round(l.end_odo - f.start_odo - g.trips.reduce((a, t) => a + (t.km || 0), 0)); if (miss >= 3) o.missing_km = miss; } }
    if (id && o.id === id) {
      o.list = g.trips.map(t => ({ id: t.id, start_ts: t.start_ts, end_ts: t.end_ts, km: t.km, track: t.track, circuit: t.circuit,
        l: t.fuel_used_l != null ? round(t.fuel_used_l, 2) : null, eur: t.fuel_used_l != null ? round(t.fuel_used_l * price(t.start_ts), 2) : null, drive_s: t.duration_s || 0,
        legs: (() => { try { const p = t.path ? JSON.parse(t.path) : null; if (p && p.legs) return p.legs.map(l => l.c); } catch (e) {} return [t.pts.map(q => [q[0], q[1]])]; })() }));
      const gc = await geoCached(env, o.list.flatMap((t, i) => { const p = g.trips[i].pts; return p.length ? [p[0], p[p.length - 1]] : []; }));
      const places = await getPlaces(env);
      o.list.forEach((t, i) => { const p = g.trips[i].pts; if (!p.length) return; const a = p[0], b = p[p.length - 1];
        t.from = placeAt(a[0], a[1], places) || gc[geoKey(a[0], a[1])] || null; t.to = placeAt(b[0], b[1], places) || gc[geoKey(b[0], b[1])] || null; });
      // Varios días: el sitio donde acaba el último trayecto de cada día es donde duermes; el que más se repite es la base
      const dayOf = ts => new Date(ts + tzOff(ts)).toISOString().slice(0, 10);
      const days = [...new Set(o.list.map(t => dayOf(t.start_ts)))];
      if (days.length > 1) {
        const nights = {};
        days.slice(0, -1).forEach(d => { const lt = [...o.list.keys()].filter(i => dayOf(o.list[i].start_ts) === d).pop(); const p = g.trips[lt].pts.slice(-1)[0]; if (p) { const k = p[0].toFixed(2) + ',' + p[1].toFixed(2); (nights[k] = nights[k] || { n: 0, p, name: o.list[lt].to }).n++; } });
        const b = Object.values(nights).sort((x, y) => y.n - x.n)[0];
        if (b) o.base = { name: b.name, nights: b.n, lat: b.p[0], lon: b.p[1] };
        o.days = days.length;
      }
      return o;
    }
    out.push(o);
  }
  if (id) throw httpError('Escapada no encontrada', 404);
  return { outings: out.reverse() };
}

function placeAt(lat, lon, places) {
  if (lat == null) return null;
  let best = null, bd = 1e9;
  for (const p of places) { const d = distKm(lat, lon, p.lat, p.lon); if (d <= Math.max(p.r || 0.4, p.rl || 0) && d < bd) { bd = d; best = p.name; } }
  return best;
}

// ---------- Nombre de un sitio sin guardar (OpenStreetMap) ----------
// Primero un comercio/lugar con nombre a menos de 70 m (p. ej. "Consum Constantí"); si no, la calle y el pueblo.
const geoKey = (lat, lon) => lat.toFixed(4) + ',' + lon.toFixed(4); // ~10 m
const UA = { 'user-agent': 'fiesta-st-garaje/1.0 (app personal)', 'accept-language': 'es' };
const POI_SKIP = /^(parking|parking_entrance|parking_space|bench|waste_basket|waste_disposal|recycling|vending_machine|post_box|bicycle_parking|toilets|telephone|atm|shelter|drinking_water|charging_station|motorcycle_parking|fountain|clock|bicycle_rental|letter_box|grit_bin|hunting_stand|loading_dock)$/;

// Pueblo o ciudad (sin calle) para dar nombre a una escapada; fuera de España se añade el país
async function geoTown(env, lat, lon) {
  const k = 't:' + geoKey(lat, lon);
  const c = await env.DB.prepare('SELECT name FROM geo WHERE k = ?').bind(k).first();
  if (c) return c.name;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=es&lat=${lat}&lon=${lon}`, { headers: UA });
    if (!r.ok) return null;
    const a = (await r.json()).address || {};
    let n = a.city || a.town || a.village || a.municipality || a.county || null;
    if (n && a.country_code && a.country_code !== 'es' && a.country) n += ', ' + a.country;
    if (n) await env.DB.prepare('INSERT OR REPLACE INTO geo VALUES (?, ?, ?)').bind(k, n, Date.now()).run();
    return n;
  } catch (e) { return null; }
}

async function geoName(env, lat, lon) {
  if (lat == null || lon == null) return null;
  const k = geoKey(lat, lon);
  const c = await env.DB.prepare('SELECT name FROM geo WHERE k = ?').bind(k).first();
  if (c) return c.name;
  let town = null, road = null, poi = null, failed = false;
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat}&lon=${lon}`, { headers: UA });
    if (r.ok) {
      const j = await r.json(), a = j.address || {};
      town = a.village || a.town || a.city || a.municipality || a.hamlet || null;
      road = a.road || a.pedestrian || a.square || null;
      if (j.name && j.category !== 'highway' && j.category !== 'building' && j.category !== 'place' && j.name !== road) poi = j.name;
    } else failed = true;
  } catch (e) { failed = true; }
  // Comercio o sitio con nombre más cercano (capa de puntos de interés de Nominatim)
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&layer=poi&zoom=18&addressdetails=1&lat=${lat}&lon=${lon}`, { headers: UA });
    if (r.ok) {
      const j = await r.json();
      const d = j.lat ? distKm(lat, lon, Number(j.lat), Number(j.lon)) : 9;
      if (j.name && d <= 0.09 && !POI_SKIP.test(j.type || '')) poi = j.name;
      else if (!j.name && j.error == null) geoDebug(env, 'poi sin nombre ' + (j.type || '') + ' ' + round(d * 1000) + 'm');
      else if (j.name) geoDebug(env, 'poi lejos ' + j.name + ' ' + round(d * 1000) + 'm');
    } else geoDebug(env, 'poi HTTP ' + r.status);
  } catch (e) { geoDebug(env, 'poi ' + e.message); }
  let name = poi ? (town && !poi.toLowerCase().includes(town.toLowerCase()) ? `${poi} ${town}` : poi)
    : road ? (town ? `${road}, ${town}` : road) : town;
  if (!name && failed) return null; // reintentar más tarde
  name = name ? String(name).slice(0, 60) : null;
  await env.DB.prepare('INSERT OR REPLACE INTO geo VALUES (?, ?, ?)').bind(k, name, Date.now()).run();
  if (GEO_DBG.length) { await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('geo_dbg', ?)").bind(JSON.stringify({ k, m: GEO_DBG.slice(-6) })).run(); GEO_DBG = []; }
  return name;
}
let GEO_DBG = [];
function geoDebug(env, m) { GEO_DBG.push(m); }
async function geoCached(env, pairs) {
  const keys = [...new Set(pairs.filter(p => p && p[0] != null).map(p => geoKey(p[0], p[1])))];
  const out = {};
  for (let i = 0; i < keys.length; i += 50) {
    const ks = keys.slice(i, i + 50);
    const { results } = await env.DB.prepare(`SELECT k, name FROM geo WHERE k IN (${ks.map(() => '?').join(',')})`).bind(...ks).all();
    for (const r of results) out[r.k] = r.name;
  }
  return out;
}
// En el cron: pone nombre a una salida/llegada pendiente por minuto (para no saturar OpenStreetMap)
async function geoBackfill(env) {
  const places = await getPlaces(env);
  const { results } = await env.DB.prepare('SELECT id, start_lat, start_lon, end_lat, end_lon FROM trips WHERE COALESCE(track, 0) = 0 ORDER BY start_ts DESC LIMIT 60').all();
  const cache = await geoCached(env, results.flatMap(t => [[t.start_lat, t.start_lon], [t.end_lat, t.end_lon]]));
  for (const t of results) for (const [la, lo] of [[t.start_lat, t.start_lon], [t.end_lat, t.end_lon]]) {
    if (la == null || placeAt(la, lo, places) || geoKey(la, lo) in cache) continue;
    await geoName(env, la, lo);
    return;
  }
}

// En el cron: calcula la ruta por carretera de un trayecto antiguo cada minuto
// Velocidad punta mínima segura: la media entre dos puntos seguidos del GPS (en línea recta) nunca supera la real
function segMaxSpeed(pts) {
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i][3] - pts[i - 1][3]) / 3600e3;
    if (dt > 0.008 && dt < 0.25) m = Math.max(m, distKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) / dt);
  }
  return Math.round(m);
}
async function fixMaxSpeed(env, t) {
  const m = segMaxSpeed(JSON.parse(t.points || '[]'));
  if (m > (t.max_speed || 0) && m < 260) await env.DB.prepare('UPDATE trips SET max_speed = ? WHERE id = ?').bind(m, t.id).run();
}

// ---------- Revisión automática ----------
// Cada noche (y con el botón de Ajustes) la app repasa sus propios datos como se haría a mano: corrige sola lo que
// sabe corregir, vuelve a aprender lo que depende de tus datos y deja apuntado lo que necesita que lo mires tú.
// La IA resume la noche en una frase. Nada se borra: solo se recalcula.
async function selfCheckNightly(env, when) {
  const local = new Date(when + tzOff(when));
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'selfcheck'").first())) { await selfCheck(env, false); return; }   // la primera, en cuanto se publica
  if (local.getUTCHours() !== 4) return;
  const day = local.toISOString().slice(0, 10);
  const done = await env.DB.prepare("SELECT v FROM kv WHERE k = 'selfcheck_day'").first();
  if (done && done.v === day) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('selfcheck_day', ?)").bind(day).run();
  await selfCheck(env, false);
}
async function selfCheck(env, manual) {
  const fixed = [], needs = [], learned = [];
  const D = 864e5, now = Date.now();
  const once = async key => { const k = 'sc_' + key; if (await env.DB.prepare('SELECT 1 FROM kv WHERE k = ?').bind(k).first()) return false; await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind(k, String(now)).run(); return true; };
  const { results: nums } = await env.DB.prepare('SELECT id, ROW_NUMBER() OVER (ORDER BY start_ts) n FROM trips').all();
  const num = Object.fromEntries(nums.map(x => [x.id, x.n]));
  const { results: tr } = await env.DB.prepare('SELECT id, start_ts, end_ts, km, fuel_used_l, max_speed, track, ghost, points, path, start_odo, end_odo FROM trips WHERE start_ts > ? ORDER BY start_ts').bind(now - 120 * D).all();
  let resmooth = false;
  for (let i = 0; i < tr.length; i++) {
    const t = tr[i];
    if (t.track || t.ghost) continue;
    // 1. Mapa que no cuadra con el cuentakilómetros → se rehace (una vez por viaje)
    let pk = null; try { pk = t.path ? JSON.parse(t.path).km : null; } catch (e) {}
    if (pk != null && t.km >= 5 && (pk > t.km * 1.15 + 1.5 || pk < t.km * 0.8 - 1) && await once('path_' + t.id)) {
      await env.DB.prepare('UPDATE trips SET path = NULL WHERE id = ?').bind(t.id).run();
      await env.DB.prepare('DELETE FROM kv WHERE k = ?').bind('nopath_' + t.id).run();
      fixed.push({ kind: 'mapa', trip: t.id, msg: `Ruta del viaje #${num[t.id]} rehecha: el mapa daba ${fmt(pk, 1)} km y el coche ${fmt(t.km)}` });
    }
    // 2. Posición vieja al arrancar
    let pts = null; try { pts = JSON.parse(t.points || '[]'); } catch (e) {}
    if (pts && pts.length > 2) {
      const ok = dropStaleStart(pts.slice());
      if (ok.length < pts.length) {
        await env.DB.prepare('UPDATE trips SET points = ?, start_lat = ?, start_lon = ?, path = NULL, elev = NULL WHERE id = ?').bind(JSON.stringify(ok), ok[0][0], ok[0][1], t.id).run();
        fixed.push({ kind: 'gps', trip: t.id, msg: `Viaje #${num[t.id]}: quitada una posición vieja del arranque` });
      }
    }
    // 3. Velocidad punta imposible
    if (t.max_speed > 220) {
      const m = pts ? segMaxSpeed(pts) : 0;
      await env.DB.prepare('UPDATE trips SET max_speed = ? WHERE id = ?').bind(m > 0 && m < 220 ? m : null, t.id).run();
      fixed.push({ kind: 'velocidad', trip: t.id, msg: `Viaje #${num[t.id]}: punta de ${t.max_speed} km/h descartada` });
    }
    // 4. Consumo imposible → se vuelve a repartir la gasolina
    const l100 = t.km >= 5 && t.fuel_used_l > 0 ? t.fuel_used_l / t.km * 100 : null;
    if (l100 != null && (l100 < 3.5 || l100 > 22) && await once('fuel_' + t.id)) {
      resmooth = true;
      fixed.push({ kind: 'consumo', trip: t.id, msg: `Viaje #${num[t.id]}: ${fmt(l100, 1)} l/100 no es creíble, se vuelve a repartir la gasolina` });
    }
    // 5. Viajes que se pisan en el tiempo (no se toca: se avisa)
    const nx = tr[i + 1];
    if (nx && !nx.ghost && nx.start_ts < t.end_ts - 60e3 && await once('overlap_' + t.id)) needs.push({ kind: 'solape', trip: t.id, msg: `Los viajes #${num[t.id]} y #${num[nx.id]} se solapan en el tiempo` });
  }
  // 6. Km que el coche no mandó
  try { const g = await ghostFill(env); if (g) fixed.push({ kind: 'sin datos', msg: `${g} trayecto${g > 1 ? 's' : ''} sin datos apuntado${g > 1 ? 's' : ''} para que cuadren los km` }); } catch (e) {}
  // 7. Rutas que fallaron hace tiempo: se reintentan
  const { results: np } = await env.DB.prepare("SELECT k FROM kv WHERE k LIKE 'nopath_%'").all();
  if (np.length) needs.push({ kind: 'mapa', msg: `${np.length} viaje${np.length > 1 ? 's' : ''} sin ruta en el mapa (se reintenta solo)` });
  // 8. Repostajes sin precio
  const { results: rf } = await env.DB.prepare('SELECT ts, station FROM refuels WHERE (price_total IS NULL OR price_total = 0) AND ts < ? AND ts > ?').bind(now - D, now - 60 * D).all();
  for (const x of rf) needs.push({ kind: 'repostaje', msg: `Falta el precio del repostaje del ${new Date(x.ts + tzOff(x.ts)).toISOString().slice(0, 10).split('-').reverse().join('/')}${x.station ? ' en ' + x.station : ''}` });
  // 9. Precios del Ministerio viejos
  try { const c = await kvJson(env, 'fuel_cache_43'); const fd = c && minDate(c.date); if (fd && now - fd > 2 * D) needs.push({ kind: 'precios', msg: `Los precios de gasolineras son del ${String(c.date).slice(0, 10)}: el Ministerio no responde` }); } catch (e) {}
  // 10. Reaprender: consumo (si hay viajes nuevos o algo raro), radios de lugares y relaciones de marchas
  const lastLearn = await kvJson(env, 'fuel_model');
  if (resmooth || !lastLearn || now - lastLearn.at > 7 * D) {
    await env.DB.prepare("DELETE FROM kv WHERE k IN ('fm_n', 'smooth_last')").run();   // el próximo minuto lo recalcula todo
    learned.push('consumo de tus depósitos');
  }
  try { await learnPlaceRadii(env); learned.push('radio de tus lugares'); } catch (e) {}
  try { const ct = await coachTrend(env); if (ct.score != null) learned.push('nota de conducción (' + ct.score + '/100 esta semana)'); } catch (e) { console.error('coach', e); }
  // Resumen con IA (si falla, uno sencillo)
  let ai = null;
  if (fixed.length || needs.length) {
    ai = await aiText(env, [
      { role: 'system', content: 'Eres la app del coche de Álvaro. Resume en una o dos frases cortas, en español, lo que has revisado y corregido esta noche. Sin saludos ni emojis. No inventes nada que no esté en la lista.' },
      { role: 'user', content: 'Corregido:\n' + (fixed.map(x => '- ' + x.msg).join('\n') || '- nada') + '\nPendiente de Álvaro:\n' + (needs.map(x => '- ' + x.msg).join('\n') || '- nada') }
    ], 160).catch(() => null);
  }
  const run = { ts: now, manual: !!manual, fixed, needs, learned, ai: ai || (fixed.length || needs.length ? `${fixed.length} corrección${fixed.length === 1 ? '' : 'es'} automática${fixed.length === 1 ? '' : 's'}${needs.length ? ` y ${needs.length} cosa${needs.length > 1 ? 's' : ''} para que mires` : ''}.` : 'Todo en orden.') };
  const prev = (await kvJson(env, 'selfcheck')) || { runs: [] };
  const out = { runs: [run, ...prev.runs].slice(0, 30) };
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('selfcheck', ?)").bind(JSON.stringify(out)).run();
  // Aviso solo si hay algo que necesite al usuario y no se había avisado ya
  const newNeeds = needs.filter(x => x.kind !== 'mapa');
  if (!manual && newNeeds.length) {
    const key = newNeeds.map(x => x.msg).join('|');
    const pv = await env.DB.prepare("SELECT v FROM kv WHERE k = 'selfcheck_needs'").first();
    if (!pv || pv.v !== key) {
      await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('selfcheck_needs', ?)").bind(key).run();
      await sendPushAll(env, { title: '🔧 La app necesita que mires algo', body: newNeeds.map(x => x.msg).join(' · '), url: '#ajustes', tag: 'selfcheck' });
    }
  }
  return out;
}

// ---------- IA: coach, facturas, avisos, voz, destino y previsión ----------
const aiJson = txt => { const m = String(txt || '').match(/\{[\s\S]*\}/); try { return m ? JSON.parse(m[0]) : null; } catch (e) { return null; } };
async function aiVision(env, prompt, img, max = 600) {
  for (const model of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it']) {
    try {
      const out = await env.AI.run(model, { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: img } }] }], max_tokens: max, temperature: 0 });
      const r = out?.response ?? out?.choices?.[0]?.message?.content ?? out;
      const txt = typeof r === 'string' ? r : JSON.stringify(r);
      if (/\{/.test(txt)) return txt;
    } catch (e) { console.error('ai ' + model, e); }
  }
  return null;
}

// Coach de conducción: datos medidos del viaje → nota de 0 a 100 y 2-3 consejos concretos escritos por la IA
async function coachFacts(env, t) {
  const { series, stats } = await tripSeries(env, t);
  const mv = series.filter(p => p.spd > 0);
  if (series.length >= 3 && !series.some(p => p.spd > 0 || p.rpm > 0)) return { nodata: true };
  if (mv.length < 3) return null;
  const n = mv.length;
  const share = f => Math.round(mv.filter(f).length / n * 100);
  const f = {
    km: t.km, minutes: Math.round((t.duration_s || 0) / 60), avg_kmh: t.avg_speed, l100: t.km > 1 && t.fuel_used_l ? round(t.fuel_used_l / t.km * 100, 1) : null,
    high_rpm_pct: share(p => p.rpm > 3500), heavy_throttle_pct: share(p => p.thr >= 70), brake_hard: series.filter(p => p.brake >= 40).length,
    low_gear_pct: share(p => p.spd >= 70 && p.gear && p.gear < 6 && p.rpm > 2600), idle_samples: series.filter(p => p.spd === 0 && p.rpm > 0).length,
    over_125_pct: share(p => p.spd > 125), cruise_rpm: stats && stats.cruise_rpm, cold_revs: stats && stats.cold_revs, warm_min: stats && stats.warm_min,
    samples: series.length
  };
  // Mismo tipo de viaje antes (km parecidos y velocidad media parecida): ¿has gastado más o menos de lo normal?
  const { results: sim } = await env.DB.prepare('SELECT km, fuel_used_l FROM trips WHERE id != ? AND COALESCE(track, 0) = 0 AND COALESCE(ghost, 0) = 0 AND km BETWEEN ? AND ? AND avg_speed BETWEEN ? AND ? AND fuel_used_l > 0 AND start_ts > ?')
    .bind(t.id, t.km * 0.6, t.km * 1.6 + 2, (t.avg_speed || 40) - 12, (t.avg_speed || 40) + 12, Date.now() - 180 * 864e5).all();
  if (sim.length >= 3) { const L = sim.reduce((a, x) => a + x.fuel_used_l, 0), K = sim.reduce((a, x) => a + x.km, 0); f.usual_l100 = round(L / K * 100, 1); f.similar_trips = sim.length; }
  let sc = 100 - f.high_rpm_pct * 0.5 - f.heavy_throttle_pct * 0.4 - Math.min(20, f.brake_hard * 4) - Math.min(15, f.low_gear_pct * 0.3) - Math.min(10, f.idle_samples * 2) - Math.min(10, f.over_125_pct * 0.3) - (f.cold_revs ? 10 : 0);
  if (f.usual_l100 && f.l100) sc += Math.max(-10, Math.min(10, (f.usual_l100 - f.l100) / f.usual_l100 * 40));
  f.score = Math.max(0, Math.min(100, Math.round(sc)));
  return f;
}
async function coachTrip(env, id, regen) {
  const key = 'coach_' + id;
  const c = await kvJson(env, key);
  if (c && c.tips && !regen) return c;
  const t = await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first();
  if (!t) throw httpError('Trayecto no encontrado', 404);
  if (t.ghost || t.track) return { id, none: t.ghost ? 'Sin datos de este trayecto' : 'En circuito no se dan consejos de ahorro' };
  const f = c && c.facts && !regen ? c.facts : await coachFacts(env, t);
  if (!f) return { id, none: 'Pocos datos para dar consejos (el coche mandó muy pocas lecturas)' };
  if (f.nodata) return { id, none: 'Tu coche no le manda a Ford la velocidad ni las vueltas mientras conduces, así que no se pueden dar consejos de conducción.' };
  let tips = null;
  const txt = await aiText(env, [
    { role: 'system', content: `Eres un instructor de conducción eficiente y segura. El coche es un ${CAR_LABEL} (${CAR_MODEL || 'gasolina'}, 6 marchas${CAR_HP ? ', ' + CAR_HP + ' CV' : ''}). Con los datos medidos de un viaje, da 2 o 3 consejos concretos en español, cada uno en una línea que empiece por "- ", con números de los datos. Si algo se hizo bien, dilo en uno de ellos. No inventes datos que no estén. Nada de saludos. Las lecturas son cada ~2 minutos, así que habla de tendencias, no de momentos exactos.` },
    { role: 'user', content: JSON.stringify(f) }
  ], 260).catch(() => null);
  if (txt) tips = txt.split('\n').map(x => x.replace(/^[-•*\d.\s]+/, '').trim()).filter(x => x.length > 8).slice(0, 3);
  if (!tips || !tips.length) {
    tips = [];
    if (f.high_rpm_pct > 20) tips.push(`El ${f.high_rpm_pct} % del tiempo ibas por encima de 3.500 rpm: cambiar antes de marcha ahorra.`);
    if (f.low_gear_pct > 10) tips.push(`A más de 70 km/h ibas a menudo en una marcha corta: en 6ª gastarías menos.`);
    if (f.brake_hard) tips.push(`${f.brake_hard} frenada${f.brake_hard > 1 ? 's' : ''} fuerte${f.brake_hard > 1 ? 's' : ''}: anticipar y soltar gas antes ahorra frenos y gasolina.`);
    if (f.cold_revs) tips.push(`Subiste a ${f.cold_revs.rpm} rpm con el motor a ${f.cold_revs.temp} °C: mejor esperar a que se caliente.`);
    if (!tips.length) tips.push('Conducción suave: sin revoluciones altas ni frenadas fuertes.');
  }
  const out = { id, score: f.score, tips, facts: f, at: Date.now() };
  await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind(key, JSON.stringify(out)).run();
  return out;
}
// Nota por semanas (las que falten se calculan sin IA, como mucho 12 por vez)
async function coachTrend(env) {
  const { results: tr } = await env.DB.prepare('SELECT * FROM trips WHERE start_ts > ? AND COALESCE(track, 0) = 0 AND COALESCE(ghost, 0) = 0 AND km >= 2 ORDER BY start_ts DESC').bind(Date.now() - 56 * 864e5).all();
  const { results: kc } = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'coach_%'").all();
  const have = {}; for (const x of kc) { try { have[x.k] = JSON.parse(x.v); } catch (e) {} }
  let made = 0;
  for (const t of tr) {
    if (have['coach_' + t.id] || made >= 12) continue;
    const f0 = await coachFacts(env, t); made++;
    const f = f0 && !f0.nodata ? f0 : null;
    const o = { id: t.id, score: f ? f.score : null, facts: f, at: Date.now() };
    have['coach_' + t.id] = o;
    await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('coach_' + t.id, JSON.stringify(o)).run();
  }
  const wk = ts => { const d = new Date(ts + tzOff(ts)); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
  const weeks = {};
  for (const t of tr) { const c = have['coach_' + t.id]; if (!c || c.score == null) continue; const w = wk(t.start_ts); (weeks[w] = weeks[w] || { week: w, n: 0, km: 0, sum: 0 }); weeks[w].n++; weeks[w].km += t.km; weeks[w].sum += c.score * t.km; }
  const list = Object.values(weeks).map(w => ({ week: w.week, trips: w.n, score: Math.round(w.sum / w.km) })).sort((a, b) => a.week.localeCompare(b.week));
  const last = list[list.length - 1], prev = list[list.length - 2];
  return { weeks: list, score: last ? last.score : null, prev: prev ? prev.score : null, pending: tr.filter(t => !have['coach_' + t.id]).length };
}

// Factura del taller por foto: gasto + qué mantenimientos se hicieron (para marcarlos hechos)
async function readInvoice(env, body) {
  const img = String(body.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > 5e6) throw httpError('La foto no es válida', 400);
  if (!env.AI) throw httpError('El lector de fotos no está activo', 503);
  const { results: mt } = await env.DB.prepare('SELECT id, name FROM maintenance ORDER BY id').all();
  const prompt = 'Es la foto de una factura u orden de reparación de un taller de coches en España. Devuelve SOLO un JSON así: ' +
    '{"total": total con IVA en euros (número), "date": "AAAA-MM-DD", "km": kilómetros del coche que ponga la factura (número o null), "shop": nombre del taller, ' +
    '"lines": [{"desc": concepto corto en español, "eur": importe (número o null)}] (como mucho 12, las principales), ' +
    '"done": lista con los nombres EXACTOS de esta lista que se hicieron según la factura: ' + JSON.stringify(mt.map(m => m.name)) + ', ' +
    '"next_km": km del próximo servicio si la factura lo indica (o null), "next_date": "AAAA-MM-DD" o null, "summary": resumen de 3 a 8 palabras}. Si algo no se ve, null. Punto decimal.';
  const txt = await aiVision(env, prompt, img, 700);
  const v = aiJson(txt);
  if (!v) throw httpError('No he podido leer la factura, prueba con otra foto más recta y con luz', 502);
  const total = Number(String(v.total ?? '').replace(',', '.'));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(v.date || '')) && Math.abs(Date.parse(v.date) - Date.now()) < 400 * 864e5 ? v.date : new Date().toISOString().slice(0, 10);
  const odo = await currentOdo(env);
  const km = Number(v.km) > 1000 && (!odo || Number(v.km) <= odo + 50) ? Math.round(Number(v.km)) : null;
  const done = (Array.isArray(v.done) ? v.done : []).map(n => mt.find(m => m.name.toLowerCase() === String(n).toLowerCase())).filter(Boolean);
  const lines = (Array.isArray(v.lines) ? v.lines : []).slice(0, 12).map(l => ({ desc: String(l.desc || '').slice(0, 60), eur: Number(l.eur) > 0 ? round(Number(l.eur), 2) : null })).filter(l => l.desc);
  const shop = v.shop ? titleCase(String(v.shop).slice(0, 40)) : null;
  return { total: total > 0 && total < 20000 ? round(total, 2) : null, date, km, km_now: odo, shop, lines, done: done.map(m => ({ id: m.id, name: m.name })),
    next_km: Number(v.next_km) > 1000 ? Math.round(Number(v.next_km)) : null, next_date: /^\d{4}-\d{2}-\d{2}$/.test(String(v.next_date || '')) ? v.next_date : null,
    desc: String(v.summary || (lines[0] && lines[0].desc) || 'Taller').slice(0, 50) + (shop ? ' · ' + shop : '') };
}
async function maintDone(env, b) {
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean);
  const km = Number(b.km) > 0 ? Math.round(Number(b.km)) : await currentOdo(env);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : new Date().toISOString().slice(0, 10);
  for (const id of ids) await env.DB.prepare('UPDATE maintenance SET last_km = ?, last_date = ? WHERE id = ?').bind(km, date, id).run();
  return listMaint(env);
}

// Avisos explicados: qué significa, lo urgente que es y qué hacer (se guarda por tipo de aviso)
async function explainAlert(env, b) {
  const text = String(b.text || '').slice(0, 200);
  if (!text) throw httpError('Falta el aviso', 400);
  const norm = text.replace(/\d+([.,]\d+)?/g, '#').toLowerCase();
  let h = 0; for (const ch of norm) h = (h * 31 + ch.charCodeAt(0)) | 0;
  const key = 'alertx_' + (h >>> 0).toString(36);
  const c = await kvJson(env, key);
  if (c && Date.now() - c.at < 60 * 864e5) return c;
  const txt = await aiText(env, [
    { role: 'system', content: `Eres un mecánico que explica avisos del coche a su dueño, en español claro. Coche: ${CAR_LABEL} (${CAR_MODEL || 'gasolina'}). Devuelve SOLO un JSON: {"urgency": "alta"|"media"|"baja", "what": qué significa en 1-2 frases, "todo": [2 o 3 pasos concretos], "short": qué hacer en menos de 70 caracteres}. Sin alarmismo, pero si hay riesgo para la seguridad dilo.` },
    { role: 'user', content: text }
  ], 300).catch(() => null);
  const v = aiJson(txt) || {};
  const out = { text, urgency: ['alta', 'media', 'baja'].includes(v.urgency) ? v.urgency : 'media', what: String(v.what || '').slice(0, 400) || null,
    todo: (Array.isArray(v.todo) ? v.todo : []).map(x => String(x).slice(0, 160)).slice(0, 3), short: String(v.short || '').slice(0, 90) || null, at: Date.now() };
  if (out.what) await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind(key, JSON.stringify(out)).run();
  return out;
}

// Voz → texto (cuando el móvil no puede reconocer la voz por sí mismo)
async function transcribe(env, b) {
  if (!env.AI) throw httpError('La IA no está activa', 503);
  const audio = String(b.audio || '').replace(/^data:[^,]+,/, '');
  if (!audio || audio.length > 6e6) throw httpError('El audio no es válido', 400);
  for (const model of ['@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper']) {
    try {
      const out = model.includes('turbo') ? await env.AI.run(model, { audio, language: 'es' })
        : await env.AI.run(model, { audio: [...Uint8Array.from(atob(audio), c => c.charCodeAt(0))] });
      const t = out && (out.text || (out.transcription_info && out.text));
      if (t && String(t).trim()) return { text: String(t).trim() };
    } catch (e) { console.error('voz', model, e); }
  }
  throw httpError('No he entendido el audio', 502);
}

// En marcha: a dónde vas seguramente (según el día y la hora), cuándo llegas y si vas más lento de lo normal
async function driveNow(env) {
  const st = await loadState(env);
  if (!st.trip) return { driving: false };
  const t0 = st.trip.start_ts, start = st.trip.start || (st.trip.pts && st.trip.pts[0]);
  if (!start) return { driving: true };
  const ck = 'pred_' + t0;
  let pred = await kvJson(env, ck);
  if (!pred) {
    const places = await getPlaces(env);
    const { results } = await env.DB.prepare('SELECT start_ts, end_ts, duration_s, start_lat, start_lon, end_lat, end_lon FROM trips WHERE COALESCE(ghost, 0) = 0 AND COALESCE(track, 0) = 0 AND start_ts > ? AND end_lat IS NOT NULL').bind(Date.now() - 180 * 864e5).all();
    const lh = ts => { const d = new Date(ts + tzOff(ts)); return { h: d.getUTCHours() + d.getUTCMinutes() / 60, we: [0, 6].includes(d.getUTCDay()) }; };
    const now = lh(t0);
    const cand = results.filter(x => distKm(x.start_lat, x.start_lon, start[0], start[1]) < 0.4);
    const score = {};
    for (const x of cand) {
      const w = lh(x.start_ts); const dh = Math.min(Math.abs(w.h - now.h), 24 - Math.abs(w.h - now.h));
      if (dh > 2) continue;
      const wt = (w.we === now.we ? 1 : 0.4) * (1 - dh / 2.5);
      const name = placeAt(x.end_lat, x.end_lon, places) || (x.end_lat.toFixed(3) + ',' + x.end_lon.toFixed(3));
      const s = score[name] = score[name] || { name, w: 0, n: 0, durs: [], lat: x.end_lat, lon: x.end_lon };
      s.w += wt; s.n++; s.durs.push(x.duration_s || 0);
    }
    const all = Object.values(score), tot = all.reduce((a, x) => a + x.w, 0);
    const best = all.sort((a, b) => b.w - a.w)[0];
    if (best && best.n >= 2 && best.w / tot >= 0.45) {
      best.durs.sort((a, b) => a - b);
      const med = best.durs[Math.floor(best.durs.length / 2)];
      pred = { to: /^-?\d/.test(best.name) ? await geoName(env, best.lat, best.lon).catch(() => null) || 'tu destino habitual' : best.name, prob: Math.round(best.w / tot * 100), usual_min: Math.round(med / 60), n: best.n, lat: best.lat, lon: best.lon };
    } else pred = { none: true };
    await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind(ck, JSON.stringify(pred)).run();
  }
  if (pred.none) return { driving: true, start_ts: t0 };
  const el = Math.round((Date.now() - t0) / 60e3);
  const eta = t0 + pred.usual_min * 60e3;
  const late = el > pred.usual_min + 4 ? el - pred.usual_min : 0;
  return { driving: true, start_ts: t0, ...pred, eta, elapsed_min: el, late_min: late };
}

// Previsión de gastos: este mes y los próximos 12 meses a tu ritmo
async function forecast(env) {
  const now = Date.now(), D = 864e5;
  const kpd = await kmPerDay(env) || 0;
  const price = await priceFinder(env);
  const p = price(now);
  const q = await env.DB.prepare('SELECT SUM(fuel_used_l) l, SUM(km) km FROM trips WHERE start_ts > ? AND COALESCE(track, 0) = 0 AND fuel_used_l > 0').bind(now - 90 * D).first();
  const l100 = q && q.km > 100 ? q.l / q.km * 100 : 8;
  const loc = new Date(now + tzOff(now));
  const y = loc.getUTCFullYear(), m = loc.getUTCMonth();
  const ms = Date.UTC(y, m, 1) - tzOff(now), me = Date.UTC(y, m + 1, 1) - tzOff(now);
  const sp = await env.DB.prepare('SELECT SUM(km) km, SUM(fuel_used_l) l FROM trips WHERE start_ts >= ? AND start_ts < ?').bind(ms, now).first();
  const daysLeft = (me - now) / D;
  const month = { km_so_far: Math.round(sp.km || 0), eur_so_far: round((sp.l || 0) * p, 0), km_end: Math.round((sp.km || 0) + kpd * daysLeft), eur_end: round(((sp.l || 0) + kpd * daysLeft * l100 / 100) * p, 0) };
  const kmYear = Math.round(kpd * 365);
  const fuelYear = round(kmYear * l100 / 100 * p, 0);
  // Lo que toca en los próximos 12 meses: mantenimientos por fecha estimada y fechas fijas, con el importe de la última vez
  const exps = await rawExpenses(env);
  const lastCost = words => { const e = exps.filter(x => words.some(w => (x.desc + ' ' + x.cat).toLowerCase().includes(w))).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0]; return e ? Number(e.eur) : null; };
  const items = [];
  try { for (const i of (await listMaint(env)).items) if (i.eta && Date.parse(i.eta) - now < 365 * D) items.push({ name: i.name, date: i.eta, eur: lastCost(i.name.toLowerCase().split(/\s+/).filter(w => w.length > 3)) }); } catch (e) {}
  try { for (const d of (await listDeadlines(env)).items) if (d.date && d.days != null && d.days >= 0 && d.days < 365) items.push({ name: d.name, date: d.date, eur: lastCost(d.name.toLowerCase().split(/\s+/).filter(w => w.length > 2)) }); } catch (e) {}
  items.sort((a, b) => a.date.localeCompare(b.date));
  const known = items.reduce((a, x) => a + (x.eur || 0), 0);
  return { km_per_day: kpd, l100: round(l100, 1), price: round(p, 3), month, year: { km: kmYear, fuel_eur: fuelYear, items, items_eur: round(known, 0), total_eur: round(fuelYear + known, 0), unpriced: items.filter(x => x.eur == null).length } };
}

async function pathBackfill(env) {
  try { await ghostFill(env); } catch (e) { console.error('trayectos sin datos', e); }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'stale_v1'").first())) { // viajes que empezaban con una posición vieja
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('stale_v1', '1')").run();
    const { results } = await env.DB.prepare('SELECT id, points FROM trips WHERE COALESCE(track, 0) = 0').all();
    for (const x of results) {
      let pts; try { pts = JSON.parse(x.points || '[]'); } catch (e) { continue; }
      const n0 = pts.length, ok = dropStaleStart(pts);
      if (ok.length === n0) continue;
      await env.DB.prepare('UPDATE trips SET points = ?, start_lat = ?, start_lon = ?, path = NULL, elev = NULL WHERE id = ?').bind(JSON.stringify(ok), ok[0][0], ok[0][1], x.id).run();
      await env.DB.prepare('DELETE FROM kv WHERE k = ?').bind('nopath_' + x.id).run();
    }
  }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'rzone_v2'").first())) { // precios de zona de los repostajes de estos días
    const { results } = await env.DB.prepare("SELECT ts FROM refuels WHERE ts > ? AND 'rzone_' || ts NOT IN (SELECT k FROM kv)").bind(Date.now() - 2 * 864e5).all();
    const tries = Number(((await env.DB.prepare("SELECT v FROM kv WHERE k = 'rzone_tries'").first()) || {}).v || 0) + 1;
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('rzone_tries', ?)").bind(String(tries)).run();
    if (!results.length || tries >= 30) await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('rzone_v2', '1')").run();
    for (const x of results) {
      const sn = await env.DB.prepare("SELECT data FROM snapshots WHERE ts <= ? AND json_extract(data, '$.location.lat') IS NOT NULL ORDER BY ts DESC LIMIT 1").bind(x.ts + 60e3).first();
      const loc = sn && JSON.parse(sn.data).location;
      if (loc) { try { const z = await refuelZone(env, x.ts, loc.lat, loc.lon); if (!z) await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('rzone_err', 'pocas gasolineras ' + x.ts).run(); } catch (e) { await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('rzone_err', String(e && e.message || e).slice(0, 200)).run(); } }
      else await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('rzone_err', 'sin ubicación ' + x.ts).run();
    }
  }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'detour_v1'").first())) { // rutas ya hechas con rodeos: se rehacen
    const { results } = await env.DB.prepare('SELECT id, path FROM trips WHERE path IS NOT NULL').all();
    for (const x of results) {
      let p; try { p = JSON.parse(x.path); } catch (e) { continue; }
      if (!p || !p.legs) continue;
      const kms = p.legs.map(l => l.c.reduce((a, q, i) => i ? a + distKm(l.c[i - 1][0], l.c[i - 1][1], q[0], q[1]) : 0, 0));
      const wp = p.legs.map(l => l.c[0]).concat([p.legs[p.legs.length - 1].c.slice(-1)[0]]);
      if (badLegs(kms, wp).length) await env.DB.prepare('UPDATE trips SET path = NULL WHERE id = ?').bind(x.id).run();
    }
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('detour_v1', '1')").run();
  }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'nullisland_v1'").first())) { // viajes con un punto 0,0 de Ford
    const { results } = await env.DB.prepare("SELECT id, points FROM trips WHERE points LIKE '%[0,0,%'").all();
    for (const x of results) {
      let pts; try { pts = JSON.parse(x.points || '[]'); } catch (e) { continue; }
      const ok = pts.filter(p => !(Math.abs(p[0]) < 0.01 && Math.abs(p[1]) < 0.01));
      if (!ok.length || ok.length === pts.length) continue;
      await env.DB.prepare('UPDATE trips SET points = ?, start_lat = ?, start_lon = ?, end_lat = ?, end_lon = ?, path = NULL, elev = NULL WHERE id = ?')
        .bind(JSON.stringify(ok), ok[0][0], ok[0][1], ok[ok.length - 1][0], ok[ok.length - 1][1], x.id).run();
    }
    await env.DB.prepare("UPDATE snapshots SET data = json_remove(data, '$.location') WHERE abs(json_extract(data, '$.location.lat')) < 0.01 AND abs(json_extract(data, '$.location.lon')) < 0.01").run();
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('nullisland_v1', '1')").run();
  }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'maxfix_v1'").first())) {
    const { results } = await env.DB.prepare('SELECT id, points, max_speed FROM trips WHERE COALESCE(track, 0) = 0').all();
    for (const x of results) await fixMaxSpeed(env, x);
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('maxfix_v1', '1')").run();
  }
  if (!(await env.DB.prepare("SELECT 1 FROM kv WHERE k = 'kmfix_v1'").first())) { // km con decimales en los cortos ya hechos
    const { results } = await env.DB.prepare('SELECT id, km, duration_s, path FROM trips WHERE km < 10 AND path IS NOT NULL').all();
    for (const x of results) {
      try { const pk = JSON.parse(x.path).km; if (pk != null && Math.abs(pk - x.km) <= 1.2 && x.duration_s > 0)
        await env.DB.prepare('UPDATE trips SET km = ?, avg_speed = ? WHERE id = ?').bind(round(pk, 1), Math.round(pk / (x.duration_s / 3600)), x.id).run(); } catch (e) {}
    }
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('kmfix_v1', '1')").run();
  }
  // Rutas que fallaron: se reintentan (a los 3 días y a la semana) por si era cosa del servidor de mapas o de un dato ya corregido
  const { results: np } = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'nopath_%'").all();
  const blocked = new Set();
  for (const x of np) {
    const [id, ts, n] = String(x.v).split('|').map(Number);
    if (ts && (n || 1) < 3 && Date.now() - ts > (n >= 2 ? 7 : 3) * 864e5) continue;
    if (!ts) continue;   // formato viejo: se reintenta ya
    blocked.add(id);
  }
  const { results: cand } = await env.DB.prepare("SELECT * FROM trips WHERE path IS NULL AND COALESCE(track, 0) = 0 AND circuit IS NULL ORDER BY start_ts DESC LIMIT 40").all();
  const t = cand.find(x => !blocked.has(x.id));
  if (!t) return;
  await fixMaxSpeed(env, t);
  const p = await tripPath(env, t, JSON.parse(t.points || '[]'));
  const old = np.find(x => x.k === 'nopath_' + t.id), n0 = old ? Number(String(old.v).split('|')[2]) || 1 : 0;
  if (!p) await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind('nopath_' + t.id, `${t.id}|${Date.now()}|${n0 + 1}`).run();
  else if (old) await env.DB.prepare('DELETE FROM kv WHERE k = ?').bind('nopath_' + t.id).run();
}

function tripPlaces(pts, places) {
  if (!pts.length || !places.length) return { from: null, to: null };
  const a = pts[0], b = pts[pts.length - 1];
  return { from: placeAt(a[0], a[1], places), to: placeAt(b[0], b[1], places) };
}

// Ida y vuelta entre dos lugares guardados (p. ej. Casa ↔ Trabajo): media de tiempo, km y coste
function commuteStats(rows, places, price) {
  if (places.length < 2) return null;
  const groups = {};
  for (const t of rows) {
    const { from, to } = tripPlaces(JSON.parse(t.points || '[]'), places);
    if (!from || !to || from === to) continue;
    const k = [from, to].sort().join(' ↔ ');
    (groups[k] = groups[k] || []).push(t);
  }
  return Object.entries(groups).map(([route, ts]) => ({
    route, count: ts.length,
    avg_min: Math.round(ts.reduce((a, t) => a + t.duration_s, 0) / ts.length / 60),
    best_min: Math.round(Math.min(...ts.map(t => t.duration_s)) / 60),
    avg_km: round(ts.reduce((a, t) => a + t.km, 0) / ts.length, 1),
    avg_cost: (() => { const c = ts.filter(t => t.fuel_used_l != null && t.km >= 3); return c.length ? round(c.reduce((a, t) => a + t.fuel_used_l * price(t.start_ts), 0) / c.length, 2) : null; })(),
    ...jamStats(ts)
  })).sort((a, b) => b.count - a.count);
}

// Atascos: minutos parado o a menos de 10 km/h (entre dos puntos seguidos del GPS) y a qué hora sales para tardar menos
function jamStats(ts) {
  let stopS = 0, n = 0;
  const slots = {};
  for (const t of ts) {
    let pts = []; try { pts = JSON.parse(t.points || '[]'); } catch (e) {}
    if (pts.length > 2) {
      let s = 0;
      for (let i = 1; i < pts.length; i++) {
        const dt = (pts[i][3] - pts[i - 1][3]) / 1000;
        if (!(dt > 0) || dt > 900) continue;
        const v = distKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) * 1.1 / (dt / 3600);
        if (v < 10) s += dt;
      }
      // el primer y el último tramo suelen ser salir del aparcamiento: no cuentan como atasco
      stopS += Math.max(0, s - 60); n++;
    }
    const d = new Date(t.start_ts + tzOff(t.start_ts)), min = d.getUTCHours() * 60 + d.getUTCMinutes();
    const k = Math.floor(min / 30) * 30;
    (slots[k] = slots[k] || []).push(t.duration_s);
  }
  const lab = k => `${String(Math.floor(k / 60)).padStart(2, '0')}:${String(k % 60).padStart(2, '0')}`;
  const sl = Object.entries(slots).filter(([, v]) => v.length >= 2).map(([k, v]) => ({ at: lab(+k), min: Math.round(v.reduce((a, b) => a + b, 0) / v.length / 60), n: v.length }))
    .sort((a, b) => a.min - b.min);
  return { stop_min: n ? round(stopS / n / 60, 1) : null, slots: sl.length >= 2 ? sl : null };
}

// ---------- Frenos: el circuito desgasta más ----------
const PAD_TRACK_FACTOR = 5;      // 1 km de circuito ≈ 5 km de carretera para las pastillas
const FLUID_DAYS_PER_TRACKDAY = 60; // cada día de circuito adelanta 2 meses el cambio de líquido

async function trackSince(env, dateStr) {
  const since = dateStr ? Date.parse(dateStr + 'T00:00:00Z') : 0;
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(km), 0) AS km, COUNT(DISTINCT date((start_ts + 3600000) / 1000, 'unixepoch')) AS days
    FROM trips WHERE track = 1 AND start_ts >= ?`).bind(since).first();
  return { km: r ? r.km : 0, days: r ? r.days : 0 };
}

async function brakeWear(env, i, odo) {
  if (!i.last_date && i.last_km == null) return i;
  if (/pastilla|disco/i.test(i.name) && i.interval_km && i.last_km != null) {
    const t = await trackSince(env, i.last_date);
    if (t.km > 0) {
      const extra = Math.round(t.km * (PAD_TRACK_FACTOR - 1));
      return { ...i, last_km: i.last_km - extra, track_note: `${fmt(t.km, 0)} km en circuito cuentan como ${fmt(t.km * PAD_TRACK_FACTOR, 0)}` };
    }
  }
  if (/l[ií]quido de frenos/i.test(i.name) && i.interval_months && i.last_date) {
    const t = await trackSince(env, i.last_date);
    if (t.days > 0) {
      const d = new Date(i.last_date + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() - t.days * FLUID_DAYS_PER_TRACKDAY);
      return { ...i, last_date: d.toISOString().slice(0, 10), real_last_date: i.last_date, track_note: `${t.days} día${t.days > 1 ? 's' : ''} de circuito: adelanta el cambio` };
    }
  }
  return i;
}

// ---------- Neumáticos montados ----------
async function getTyreSet(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'tyre_set'").first();
  const t = row ? JSON.parse(row.v) : { model: null, size: null, mounted_date: null, mounted_km: null, rotated_km: null };
  const odo = await currentOdo(env);
  const out = { ...t, odometer: odo, km: null, track_km: 0, track_days: 0, rotate_in_km: null };
  const ctr = await env.DB.prepare("SELECT v FROM kv WHERE k = 'cold_tyres'").first();
  if (ctr) { const h = JSON.parse(ctr.v); out.cold = h[h.length - 1] || null; }
  if (t.mounted_km != null && odo != null) out.km = Math.max(0, Math.round(odo - t.mounted_km));
  if (t.mounted_date) Object.assign(out, (({ km, days }) => ({ track_km: round(km, 1), track_days: days }))(await trackSince(env, t.mounted_date)));
  out.track_km = round((out.track_km || 0) + (t.track_extra_km || 0), 0);
  out.track_days = (out.track_days || 0) + (t.track_extra_days || 0);
  const base = t.rotated_km ?? t.mounted_km;
  if (base != null && odo != null) out.rotate_in_km = Math.round(base + 10000 - odo);
  // Vida orientativa: semi-slick (SuperSport R/RS, Cup, Trofeo) ~20.000 km; deportivo de calle como la SuperSport ~35.000 km;
  // cada km de circuito gasta como ~8 de carretera. Se puede fijar a mano con life_km.
  out.life_km = t.life_km || (/supersport\s*rs?\b|cup|trofeo|semi/i.test(t.model || '') ? 20000 : /supersport|pilot sport 4|ps4|p zero/i.test(t.model || '') ? 35000 : 40000);
  // Con medidas del dibujo se calcula el desgaste real (la rueda más gastada manda). Nuevas: ~7 mm; mínimo legal 1,6 mm.
  const tr = (t.tread || []).filter(x => x.km != null);
  if (tr.length && t.mounted_km != null) {
    const zmin = z => z == null ? null : typeof z === 'number' ? z : Math.min(...[z.o, z.c, z.i].filter(v => v != null));
    const minOf = x => Math.min(...['fl', 'fr', 'rl', 'rr'].map(k => zmin(x[k])).filter(v => v != null));
    const last = tr[tr.length - 1], lastMin = minOf(last);
    // Dibujo de nuevas: el que pongas; si no, Eagle F1 SuperSport 225/40 R18 = 9/32" ≈ 7,1 mm (ficha de la medida); otros, 7,5 mm
    const newMm = t.new_mm || (/supersport/i.test(t.model || '') ? 7.1 : 7.5);
    let rate = null; // mm por cada 1.000 km
    if (tr.length >= 2 && last.km - tr[0].km >= 2000) rate = (minOf(tr[0]) - lastMin) / ((last.km - tr[0].km) / 1000);
    if (!(rate > 0) && last.km - t.mounted_km >= 2000) rate = (newMm - lastMin) / ((last.km - t.mounted_km) / 1000);
    out.tread_last = { ...last, min: lastMin };
    out.tread_prev = tr.length >= 2 ? tr[tr.length - 2] : null;
    out.new_mm = newMm;
    // Cómo se gastan: centro (presión alta), hombros (presión baja) o un lado (alineación/caída)
    const NAMES = { fl: 'delantera izq.', fr: 'delantera der.', rl: 'trasera izq.', rr: 'trasera der.' };
    out.tread_notes = [];
    for (const k of ['fl', 'fr', 'rl', 'rr']) {
      const z = last[k];
      if (!z || typeof z !== 'object' || z.o == null || z.c == null || z.i == null) continue;
      if (z.c < Math.min(z.o, z.i) - 0.5) out.tread_notes.push(`${NAMES[k]}: más gastada en el centro (suele ser presión alta)`);
      else if (z.o < z.c - 0.5 && z.i < z.c - 0.5) out.tread_notes.push((out.track_km || t.track_extra_km) > 0
        ? `${NAMES[k]}: hombros más gastados que el centro (normal si vas a circuito: en curva apoya el hombro; si no, sería presión baja)`
        : `${NAMES[k]}: gastados los dos hombros (suele ser presión baja)`);
      else if (Math.abs(z.o - z.i) >= 0.8) out.tread_notes.push(`${NAMES[k]}: más gastada por ${z.i < z.o ? 'dentro' : 'fuera'} (revisa alineación/caída)`);
    }
    out.tread_rate = rate > 0 ? round(rate, 2) : null;
    if (rate > 0) {
      const sinceKm = odo != null ? odo - last.km : 0;
      const nowMm = Math.max(0, lastMin - rate * sinceKm / 1000);
      out.tread_now = round(nowMm, 1);
      out.left_km = Math.max(0, Math.round((nowMm - 1.6) / rate * 1000));
      out.left_3mm_km = Math.max(0, Math.round((nowMm - 3) / rate * 1000));
      out.life_km = Math.round((newMm - 1.6) / rate * 1000);
      out.from_tread = true;
    }
  }
  if (out.km != null && !out.from_tread) {
    const used = out.km + (out.track_km || 0) * 7;
    out.left_km = Math.max(0, Math.round(out.life_km - used));
  }
  if (out.left_km != null) {
    const kpd = await kmPerDay(env);
    out.eta = kpd > 1 ? etaDate(out.left_km / kpd) : null;
  }
  return out;
}

async function setTyreSet(env, b) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'tyre_set'").first();
  const t = row ? JSON.parse(row.v) : {};
  const n = v => (v === '' || v == null || isNaN(Number(String(v).replace(/\./g, '').replace(',', '.'))) ? null : Math.round(Number(String(v).replace(/\./g, '').replace(',', '.'))));
  if (b.rotated) t.rotated_km = await currentOdo(env);
  else if (b.tread) {
    // Medida del dibujo en mm de cada rueda (con medidor o con una moneda de 1 €)
    const mm = v => { const x = Number(String(v ?? '').replace(',', '.')); return x > 0.5 && x < 12 ? round(x, 1) : null; };
    // Cada rueda: exterior, centro e interior (o un solo número)
    const zones = v => {
      if (v && typeof v === 'object') { const z = { o: mm(v.o), c: mm(v.c), i: mm(v.i) }; return [z.o, z.c, z.i].some(x => x != null) ? z : null; }
      const x = mm(v); return x != null ? { o: null, c: x, i: null } : null;
    };
    const m = { date: new Date(Date.now() + tzOff(Date.now())).toISOString().slice(0, 10), km: await currentOdo(env) };
    for (const k of ['fl', 'fr', 'rl', 'rr']) m[k] = zones(b.tread[k]);
    if (!['fl', 'fr', 'rl', 'rr'].some(k => m[k])) throw httpError('Pon al menos una medida en mm', 400);
    t.tread = [...(t.tread || []).filter(x => x.date !== m.date), m].slice(-20);
    if (b.new_mm != null && b.new_mm !== '') t.new_mm = mm(b.new_mm);
  } else {
    t.model = String(b.model || '').trim().slice(0, 60) || null;
    t.size = String(b.size || '').trim().slice(0, 30) || null;
    t.mounted_date = /^\d{4}-\d{2}-\d{2}$/.test(b.mounted_date || '') ? b.mounted_date : null;
    t.mounted_km = n(b.mounted_km);
    // Tandas de circuito de antes de tener la app (o que la app no vio): vueltas × longitud
    if (b.track_extra_km != null) { const x = Number(String(b.track_extra_km).replace(',', '.')); t.track_extra_km = x >= 0 && x < 20000 ? round(x, 0) : t.track_extra_km || 0; }
    if (b.track_extra_days != null) { const x = Number(b.track_extra_days); t.track_extra_days = x >= 0 && x < 200 ? Math.round(x) : t.track_extra_days || 0; }
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('tyre_set', ?)").bind(JSON.stringify(t)).run();
  return getTyreSet(env);
}

// ---------- Días de circuito ----------
async function trackDays(env) {
  const { results } = await env.DB.prepare(
    `SELECT date((start_ts + 3600000) / 1000, 'unixepoch') AS day, COALESCE(circuit, 'Circuito') AS circuit,
      COUNT(*) AS sessions, SUM(km) AS km, SUM(duration_s) AS secs, MAX(max_speed) AS top_speed, MAX(max_rpm) AS top_rpm,
      MAX(max_oil) AS top_temp, SUM(fuel_used_l) AS fuel_l, MIN(start_ts) AS first_ts
     FROM trips WHERE track = 1 GROUP BY day, COALESCE(circuit, 'Circuito') ORDER BY day DESC LIMIT 60`).all();
  const price = await priceFinder(env);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'track_notes'").first();
  const notes = row ? JSON.parse(row.v) : {};
  return { days: results.map(d => ({ ...d, km: round(d.km || 0, 1), fuel_l: d.fuel_l != null ? round(d.fuel_l, 1) : null,
    cost_eur: d.fuel_l != null ? round(d.fuel_l * price(d.first_ts), 2) : null, note: notes[d.day + '|' + d.circuit] || '' })) };
}

async function setTrackNote(env, b) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'track_notes'").first();
  const notes = row ? JSON.parse(row.v) : {};
  const key = String(b.day || '') + '|' + String(b.circuit || '');
  const note = String(b.note || '').trim().slice(0, 2000);
  if (note) notes[key] = note; else delete notes[key];
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('track_notes', ?)").bind(JSON.stringify(notes)).run();
  return { ok: true };
}

// ---------- Fechas: ITV, seguro, impuesto ----------
async function rawDeadlines(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'deadlines'").first();
  return row ? JSON.parse(row.v) : [
    { id: 'itv', name: 'ITV', date: null }, { id: 'seguro', name: 'Seguro', date: null }, { id: 'ivtm', name: 'Impuesto de circulación', date: null }
  ];
}

async function listDeadlines(env) {
  const now = Date.now();
  const items = (await rawDeadlines(env)).map(d => {
    const days = d.date ? Math.ceil((Date.parse(d.date + 'T00:00:00Z') - now) / 86400e3) : null;
    return { ...d, days, status: days == null ? 'sin datos' : days < 0 ? 'vencido' : days <= 30 ? 'pronto' : 'ok' };
  }).sort((a, b) => (a.days ?? 1e9) - (b.days ?? 1e9));
  return { items };
}

async function saveDeadline(env, b) {
  const list = await rawDeadlines(env);
  const name = String(b.name || '').trim().slice(0, 50);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
  const i = list.findIndex(d => d.id === b.id);
  if (i >= 0) list[i] = { ...list[i], name: name || list[i].name, date };
  else { if (!name) throw httpError('Ponle un nombre', 400); list.push({ id: 'd' + Date.now(), name, date }); }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('deadlines', ?)").bind(JSON.stringify(list)).run();
  return listDeadlines(env);
}

async function deleteDeadline(env, id) {
  const list = (await rawDeadlines(env)).filter(d => d.id !== id);
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('deadlines', ?)").bind(JSON.stringify(list)).run();
  return listDeadlines(env);
}

// ---------- Widget (Scriptable / Atajos) ----------
async function widget(env) {
  const c = await getLive(env); // lo que lee el widget también cuenta para detectar el arranque
  return {
    range_km: c.range_km, fuel_pct: c.fuel_pct, locked: c.locked, doors_open: c.doors_open || [],
    tyres: c.tyres, tyres_low: c.tyres_low || [], battery_v: c.battery_v, battery_soc: c.battery_soc ?? null, odometer_km: c.odometer_km,
    alerts: c.alerts || [], data_ts: c.data_ts || c.ts, circuit: c.circuit || null,
    lock_checking: !!c.lock_checking, lock_ts: c.lock_ts || null, conn: c.conn || null, last_lock_cmd: (c.cmd_states || []).find(x => /lock/i.test(x.name)) || null, windows_open: c.windows_open || [],
    engine_c: c.oil_c ?? c.coolant_c ?? null, oil_life_pct: c.oil_life_pct ?? null, battery_soc: c.battery_soc ?? null,
    name: CAR_LABEL === 'Tu coche' ? null : CAR_LABEL,
    ignition: c.ignition, speed_kmh: c.speed_kmh || 0, next: await widgetNext(env),
    week: await (async () => { try { const now = Date.now(), w = await weekStats(env, now - 7 * 86400e3, now, await priceFinder(env)); return { km: Math.round(w.km), eur: round(w.eur, 2) }; } catch (e) { return null; } })(),
    odd: await (async () => { try { const a = await anomalies(env, true); return a.length ? a[0].title.replace(/^\S+\s/, '') : null; } catch (e) { return null; } })()
  };
}

// Lo próximo que toca: fecha o mantenimiento más cercano
async function widgetNext(env) {
  try {
    const { items: dl } = await listDeadlines(env);
    const { items: mt } = await listMaint(env);
    const c = [];
    for (const d of dl) if (d.days != null && d.days <= 60) c.push({ text: d.days < 0 ? `${d.name} vencido` : `${d.name} en ${d.days} d`, urgent: d.days <= 7, w: d.days });
    for (const m of mt) if (m.status === 'vencido' || m.status === 'pronto') c.push({ text: `${m.name}: ${m.summary.split(' · ')[0]}`, urgent: m.status === 'vencido', w: m.status === 'vencido' ? -1 : 30 });
    c.sort((a, b) => a.w - b.w);
    return c[0] || null;
  } catch (e) { return null; }
}

async function circuitStats(env) {
  const { results } = await env.DB.prepare(
    `SELECT circuit, COUNT(*) AS sessions, COUNT(DISTINCT date((start_ts + 3600000) / 1000, 'unixepoch')) AS days,
      MAX(max_speed) AS top_speed, MAX(max_rpm) AS top_rpm, MAX(max_oil) AS top_temp, SUM(km) AS km,
      SUM(duration_s) AS secs, MAX(start_ts) AS last_ts
     FROM trips WHERE circuit IS NOT NULL GROUP BY circuit ORDER BY last_ts DESC`
  ).all();
  return { circuits: results, known: CIRCUITS.map(c => c.name), custom: CUSTOM_CIRCUITS };
}

async function getTrack(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'track'").first();
  const t = row ? JSON.parse(row.v) : {};
  return { until: t.until || null, active: !!(t.until && t.until > Date.now()) };
}

async function setTrack(env, b) {
  let until = null;
  if (b.until === 'midnight') {
    const d = new Date(Date.now() + tzOff(Date.now()));
    d.setUTCHours(23, 59, 0, 0);
    until = d.getTime() - 3600e3;
  } else if (Number(b.hours) > 0 && Number(b.hours) <= 24) until = Date.now() + Number(b.hours) * 3600e3;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('track', ?)").bind(JSON.stringify({ until })).run();
  await env.DB.prepare("DELETE FROM kv WHERE k = 'live_cache'").run();
  return getTrack(env);
}

// Presiones de referencia propias (bar). Si no hay, se usan las que manda el coche.
async function getTyrePrefs(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'tyre_prefs'").first();
  return { front: null, rear: null, ...(row ? JSON.parse(row.v) : {}) };
}

async function setTyrePrefs(env, b) {
  const v = x => { const n = parseFloat(String(x ?? '').replace(',', '.')); return n >= 1.5 && n <= 3.5 ? Math.round(n * 100) / 100 : null; };
  const t = { front: v(b.front), rear: v(b.rear) };
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('tyre_prefs', ?)").bind(JSON.stringify(t)).run();
  await env.DB.prepare("DELETE FROM kv WHERE k = 'live_cache'").run();
  return t;
}

function applyTyrePrefs(car, pr) {
  if (!car || !car.tyres || (!pr.front && !pr.rear)) return car;
  const car_ref = car.tyre_ref || {};
  const ref = { ...car_ref };
  if (pr.front) ref.fl = ref.fr = pr.front;
  if (pr.rear) ref.rl = ref.rr = pr.rear;
  car.tyre_ref = ref;
  car.tyre_ref_custom = true;
  // Baja: más de un 12 % por debajo de tu presión, o el coche la marca como baja
  const carLow = car.tyres_low_car || car.tyres_low || [];
  car.tyres_low_car = carLow;
  car.tyres_low = Object.keys(car.tyres).filter(k => car.tyres[k] != null && ((ref[k] && car.tyres[k] < ref[k] * 0.88) || carLow.includes(k)));
  return car;
}

async function getGuard(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'guard'").first();
  return { enabled: false, night: true, from: '00:00', to: '06:00', ...(row ? JSON.parse(row.v) : {}) };
}

async function setGuard(env, b) {
  const t = v => (/^\d{2}:\d{2}$/.test(v || '') ? v : null);
  const g = { ...(await getGuard(env)) };
  if (typeof b.enabled === 'boolean') g.enabled = b.enabled;
  if (typeof b.night === 'boolean') g.night = b.night;
  if (t(b.from)) g.from = b.from;
  if (t(b.to)) g.to = b.to;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('guard', ?)").bind(JSON.stringify(g)).run();
  return g;
}

function guardActive(g, ts) {
  if (g.enabled) return true;
  if (!g.night) return false;
  const now = hhmm(ts);
  return g.from <= g.to ? now >= g.from && now < g.to : now >= g.from || now < g.to;
}

async function getParking(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'parking'").first();
  return row ? JSON.parse(row.v) : null;
}

async function setParking(env, b) {
  const p = await getParking(env);
  if (!p) throw httpError('Todavía no hay ningún aparcamiento guardado', 404);
  if ('note' in b) p.note = b.note ? String(b.note).slice(0, 120) : null;
  if ('minutes' in b) {
    const min = Number(b.minutes);
    p.timer_at = min > 0 && min <= 24 * 60 ? Date.now() + min * 60e3 : null;
    p.timer_warned = false;
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('parking', ?)").bind(JSON.stringify(p)).run();
  return p;
}

async function parkingTimer(env) {
  const p = await getParking(env);
  if (!p || !p.timer_at) return;
  const left = p.timer_at - Date.now();
  if (left <= 10 * 60e3 && !p.timer_warned) {
    p.timer_warned = true;
    await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('parking', ?)").bind(JSON.stringify(p)).run();
    await sendPushAll(env, { title: 'Aparcamiento', body: left > 60e3 ? `Te quedan ${Math.round(left / 60e3)} minutos de aparcamiento.` : 'Se ha acabado el tiempo de aparcamiento.', url: '#estado', tag: 'parking', urgent: true });
  }
}

async function exportAll(env) {
  const all = async sql => (await env.DB.prepare(sql).all()).results;
  const [snapshots, refuels, trips, maintenance, kv] = await Promise.all([
    all('SELECT ts, odometer, fuel_pct, battery_v, data FROM snapshots ORDER BY ts'),
    all('SELECT * FROM refuels ORDER BY ts'),
    all('SELECT * FROM trips ORDER BY start_ts'),
    all('SELECT * FROM maintenance ORDER BY id'),
    all("SELECT k, v FROM kv WHERE k NOT IN ('ford', 'vapid', 'ford_raw', 'ford_raw_at', 'live_cache', 'state', 'daily') AND k NOT LIKE 'fuel_cache_%' AND k NOT LIKE 'nopath_%' AND k NOT IN ('geo_dbg', 'route_err')")
  ]);
  return { app: 'fiesta-st-garaje', schema: SCHEMA, exported_at: new Date().toISOString(), source: src(env) || 'mock', snapshots, refuels, trips, maintenance, settings: kv };
}

async function tripRecords(env) {
  const cols = 'id, start_ts, km, duration_s, avg_speed, max_speed, max_rpm, fuel_used_l';
  const q = sql => env.DB.prepare(sql).first();
  const [top, eff, longest, rpm] = await Promise.all([
    q(`SELECT ${cols} FROM trips WHERE COALESCE(track, 0) = 0 ORDER BY max_speed DESC LIMIT 1`),
    q(`SELECT ${cols}, fuel_used_l / km * 100 AS l100 FROM trips WHERE COALESCE(track, 0) = 0 AND km >= 5 AND fuel_used_l > 0 ORDER BY l100 ASC LIMIT 1`),
    q(`SELECT ${cols} FROM trips WHERE COALESCE(track, 0) = 0 ORDER BY km DESC LIMIT 1`),
    q(`SELECT ${cols} FROM trips WHERE COALESCE(track, 0) = 0 ORDER BY max_rpm DESC LIMIT 1`)
  ]);
  if (eff) eff.l100 = round(eff.l100, 1);
  return { top_speed: top, best_eff: eff, longest, top_rpm: rpm };
}

// Presiones y frío: a las 20:00 mira la mínima de esta noche donde está aparcado y calcula cómo marcarán
// las ruedas por la mañana (la presión baja ~0,1 bar cada 8-10 °C). Avisa solo si quedarán por debajo de las tuyas.
async function coldPressureAlert(env, when) {
  const local = new Date(when + tzOff(when));
  if (local.getUTCHours() !== 20) return;
  const day = local.toISOString().slice(0, 10);
  const sent = await env.DB.prepare("SELECT v FROM kv WHERE k = 'coldpress_sent'").first();
  if (sent && sent.v === day) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('coldpress_sent', ?)").bind(day).run();
  const prefs = await getTyrePrefs(env);
  if (!prefs.front || !prefs.rear) return;
  const ct = await env.DB.prepare("SELECT v FROM kv WHERE k = 'cold_tyres'").first();
  const ref = ct ? JSON.parse(ct.v).filter(h => Date.now() - h.ts < 5 * 86400e3).pop() : null;
  if (!ref) return;
  const st = await loadState(env);
  const loc = st.parked || (await getLive(env).catch(() => null))?.location;
  if (!loc || loc.lat == null) return;
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.lat.toFixed(3)}&longitude=${loc.lon.toFixed(3)}&hourly=temperature_2m&past_days=5&forecast_days=2&timezone=UTC`, { headers: UA });
  if (!r.ok) return;
  const h = (await r.json()).hourly;
  const at = ts => { const k = new Date(ts).toISOString().slice(0, 13) + ':00'; const i = h.time.indexOf(k); return i >= 0 ? h.temperature_2m[i] : null; };
  const tRef = at(ref.ts);
  const now = Date.now(), night = h.time.map((t, i) => [Date.parse(t + 'Z'), h.temperature_2m[i]]).filter(([t]) => t > now && t < now + 13 * 3600e3);
  if (tRef == null || !night.length) return;
  const tMin = Math.min(...night.map(x => x[1]));
  const k = (tMin + 273.15) / (tRef + 273.15), adj = p => p != null ? round((p + 1.013) * k - 1.013, 2) : null;
  const f = [adj(ref.fl), adj(ref.fr)].filter(x => x != null), b = [adj(ref.rl), adj(ref.rr)].filter(x => x != null);
  if (!f.length || !b.length) return;
  const pf = Math.min(...f), pb = Math.min(...b);
  if (pf >= prefs.front - 0.08 && pb >= prefs.rear - 0.08) return;
  await sendPushAll(env, { title: '🥶 Frío esta noche', url: '#taller', tag: 'coldpress',
    body: `Bajará a ${fmt(tMin, 0)} °C. Mañana a primera hora las ruedas marcarán unos ${fmt(pf, 2)} delante y ${fmt(pb, 2)} detrás, por debajo de tus ${fmt(prefs.front, 2)} / ${fmt(prefs.rear, 2)}. Es por el frío: cuando se calienten volverán a lo normal. Si quieres llevarlas justas en frío, infla ${fmt(Math.max(prefs.front - pf, prefs.rear - pb), 1)} bar.` });
}

// Resumen semanal: domingo a las 21:00 (hora de España), comparado con la semana anterior
async function weeklyPush(env, when) {
  const local = new Date(when + tzOff(when));
  if (local.getUTCDay() !== 0 || local.getUTCHours() !== 21) return;
  const day = local.toISOString().slice(0, 10);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'weekly_sent'").first();
  if (row && row.v === day) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('weekly_sent', ?)").bind(day).run();
  const w = await weeklySummary(env);
  if (w) await sendPushAll(env, w);
}
async function weekStats(env, a, b, price) {
  const { results } = await env.DB.prepare('SELECT km, fuel_used_l, start_ts, duration_s, max_speed FROM trips WHERE start_ts >= ? AND start_ts < ?').bind(a, b).all();
  const o = { n: results.length, km: 0, l: 0, eur: 0, s: 0, top: 0 };
  for (const t of results) { o.km += t.km || 0; o.l += t.fuel_used_l || 0; o.eur += (t.fuel_used_l || 0) * price(t.start_ts); o.s += t.duration_s || 0; o.top = Math.max(o.top, t.max_speed || 0); }
  return o;
}
async function weeklySummary(env) {
  const now = Date.now(), price = await priceFinder(env);
  const t = await weekStats(env, now - 7 * 86400e3, now, price), p = await weekStats(env, now - 14 * 86400e3, now - 7 * 86400e3, price);
  if (!t.n) return { title: 'Tu semana con el coche', body: 'Esta semana el coche no se ha movido.', url: '#viajes', tag: 'weekly' };
  const pc = (x, y) => y > 0 ? ` (${x >= y ? '+' : '−'}${Math.abs(Math.round((x - y) / y * 100))} %)` : '';
  const parts = [`${fmt(t.km)} km${pc(t.km, p.km)}`, `${fmt(t.eur, 2)} € de gasolina${pc(t.eur, p.eur)}`];
  if (t.km > 20 && t.l) parts.push(`${fmt(t.l / t.km * 100, 1)} l/100` + (p.km > 20 && p.l ? ` (antes ${fmt(p.l / p.km * 100, 1)})` : ''));
  parts.push(`${Math.floor(t.s / 3600)} h ${String(Math.round(t.s % 3600 / 60)).padStart(2, '0')} al volante en ${t.n} trayectos`);
  try {
    const { commute } = await listTrips(env, 200);
    const c = commute && commute[0];
    if (c) {
      const { results } = await env.DB.prepare('SELECT points, duration_s FROM trips WHERE start_ts >= ?').bind(now - 7 * 86400e3).all();
      const places = await getPlaces(env);
      const wk = results.filter(x => { const { from: a, to: b } = tripPlaces(JSON.parse(x.points || '[]'), places); return a && b && a !== b && [a, b].sort().join(' ↔ ') === c.route; });
      if (wk.length) parts.push(`${c.route}: ${wk.length} viajes, media ${Math.round(wk.reduce((s, x) => s + x.duration_s, 0) / wk.length / 60)} min`);
    }
  } catch (e) { /* sin lugares */ }
  const { items } = await listMaint(env);
  const due = items.filter(i => i.status === 'vencido' || i.status === 'pronto').length;
  if (due) parts.push(`${due} tarea${due > 1 ? 's' : ''} de taller pendiente${due > 1 ? 's' : ''}`);
  // Una o dos frases de la IA con lo importante de la semana (si no responde, se manda solo con los números)
  let note = null;
  try {
    const { trips: tl } = await listTrips(env, 60);
    const wk = tl.filter(x => x.start_ts >= now - 7 * 86400e3).map(x => `${dEs(x.start_ts)} ${x.track ? 'circuito' : (x.from || '?') + '→' + (x.to || '?')} ${x.km} km ${Math.round(x.duration_s / 60)} min ${x.fuel_used_l && x.km ? round(x.fuel_used_l / x.km * 100, 1) + ' l/100' : ''} ${x.cost_eur ?? ''} €`).join('\n');
    note = await aiText(env, [{ role: 'system', content: 'Escribes el comentario de una notificación semanal sobre un coche. En español de España, tuteando, máximo 2 frases cortas (menos de 220 caracteres en total). Di lo más destacable de la semana comparando con la anterior y, si tiene sentido, un consejo práctico. Sin saludos, sin emojis, sin repetir todos los números.' },
      { role: 'user', content: `Esta semana: ${parts.join(' · ')}\nSemana anterior: ${fmt(p.km)} km, ${fmt(p.eur, 2)} €, ${p.km > 20 && p.l ? fmt(p.l / p.km * 100, 1) + ' l/100' : '?'}\nTrayectos:\n${wk}` }], 120);
    if (note) note = note.replace(/^["“]|["”]$/g, '').slice(0, 260);
  } catch (e) { console.error('ia semanal', e); }
  return { title: '📅 Tu semana con el coche', body: (note ? note + '\n' : '') + parts.join(' · '), url: '#viajes', tag: 'weekly' };
}

// Al volver a casa de una escapada: notificación con el resumen (5 min después de aparcar, una sola vez)
async function outingPush(env) {
  const st = await loadState(env);
  if (st.trip) return;
  const last = await env.DB.prepare('SELECT id, end_ts, end_lat, end_lon FROM trips ORDER BY start_ts DESC LIMIT 1').first();
  if (!last || last.end_lat == null) return;
  const age = Date.now() - last.end_ts;
  if (age < 5 * 60e3 || age > 60 * 60e3) return;
  const done = await env.DB.prepare("SELECT v FROM kv WHERE k = 'outing_pushed'").first();
  if (done && Number(done.v) === last.id) return;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('outing_pushed', ?)").bind(String(last.id)).run();
  const places = await getPlaces(env);
  if (places.length && Math.min(...places.map(h => distKm(last.end_lat, last.end_lon, h.lat, h.lon))) >= FAR_KM) return; // aún no has vuelto
  const { outings: os } = await outings(env);
  const o = os[0];
  if (!o || o.end_ts !== last.end_ts) return;
  const name = o.town || (o.place || '').split(', ').pop() || 'tu escapada';
  const h = `${Math.floor(o.drive_s / 3600)} h ${String(Math.round(o.drive_s % 3600 / 60)).padStart(2, '0')}`;
  await sendPushAll(env, { title: '🧭 De vuelta de ' + name, url: '#viajes', tag: 'outing',
    body: `${fmt(o.km)} km · ${h} al volante · ${fmt(o.cost_eur, 2)} € de gasolina (${fmt(o.l100, 1)} l/100)${o.max_alt != null ? ` · hasta ${fmt(o.max_alt)} m de altura` : ''}` });
}

// ---------- Gasolineras (datos oficiales del Ministerio) ----------

function distKm(a, b, c, d) {
  const R = 6371, r = x => x * Math.PI / 180;
  const h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Centro aproximado de cada provincia (código INE) para saber dónde buscar gasolineras.
const PROVINCES = {
  '01': [42.85, -2.67], '02': [38.83, -1.98], '03': [38.48, -0.57], '04': [37.17, -2.33], '05': [40.57, -4.93], '06': [38.71, -6.42],
  '07': [39.57, 2.9], '08': [41.73, 1.98], '09': [42.37, -3.59], '10': [39.71, -6.16], '11': [36.55, -5.76], '12': [40.24, -0.15],
  '13': [38.92, -3.82], '14': [37.99, -4.81], '15': [43.13, -8.43], '16': [39.9, -2.19], '17': [42.13, 2.67], '18': [37.31, -3.27],
  '19': [40.82, -2.62], '20': [43.15, -2.2], '21': [37.57, -6.83], '22': [42.2, -0.07], '23': [37.96, -3.44], '24': [42.61, -5.84],
  '25': [42.05, 1.05], '26': [42.28, -2.52], '27': [43.0, -7.56], '28': [40.5, -3.71], '29': [36.81, -4.72], '30': [38.0, -1.5],
  '31': [42.67, -1.65], '32': [42.2, -7.59], '33': [43.29, -5.99], '34': [42.37, -4.53], '35': [28.4, -14.9], '36': [42.43, -8.46],
  '37': [40.8, -6.06], '38': [28.29, -17.2], '39': [43.2, -4.03], '40': [41.17, -4.05], '41': [37.43, -5.68], '42': [41.62, -2.59],
  '43': [41.06, 0.83], '44': [40.66, -0.82], '45': [39.79, -4.15], '46': [39.37, -0.79], '47': [41.63, -4.85], '48': [43.24, -2.85],
  '49': [41.73, -6.0], '50': [41.62, -1.06], '51': [35.89, -5.32], '52': [35.29, -2.94]
};
function provincesNear(lat, lon, n = 2) {
  return Object.entries(PROVINCES).map(([c, [a, b]]) => [c, distKm(lat, lon, a, b)]).sort((x, y) => x[1] - y[1]).slice(0, n).map(x => x[0]);
}

async function fuelStationsNear(env, lat, lon) {
  const provs = provincesNear(lat, lon, 2);
  const res = await Promise.allSettled(provs.map(p => fuelStations(env, p)));
  const ok = res.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!ok.length) throw res[0].reason;
  const seen = new Set();
  return { date: ok[0].date, stale: ok.some(r => r.stale), list: ok.flatMap(r => r.list).filter(s => !seen.has(s.id) && seen.add(s.id)) };
}

async function fuelStations(env, prov) {
  prov = prov || env.PROVINCE || '43';
  const ck = 'fuel_cache_' + prov;
  const row = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(ck).first();
  if (row) {
    const c = JSON.parse(row.v);
    if (Date.now() - c.at < 3600e3) return c;
  }
  // Sin caché de Cloudflare: si el Ministerio falla, la caché seguía dando por buena una respuesta vieja durante días
  let j = null; const tried = [];
  for (const base of FUEL_APIS) {
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch(base + prov, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (FiestaSTGaraje)' }, cf: { cacheTtl: 0, cacheEverything: false }, signal: ctl.signal });
      clearTimeout(to);
      tried.push(new URL(base).host + ' ' + res.status);
      if (!res.ok) continue;
      const x = await res.json();
      if (x && Array.isArray(x.ListaEESSPrecio) && x.ListaEESSPrecio.length) { j = x; break; }
    } catch (e) { tried.push(new URL(base).host + ' ' + (e.name === 'AbortError' ? 'sin respuesta' : 'error')); }
  }
  try { await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fuel_api_last', ?)").bind(JSON.stringify({ prov, at: Date.now(), ok: !!j, tried, fecha: j ? j.Fecha : null })).run(); } catch (e) {}
  if (!j) {
    if (row) { const c = JSON.parse(row.v); c.stale = true; return c; }
    throw httpError('El servicio de precios del Ministerio no responde ahora mismo', 502);
  }
  const n = v => { const x = parseFloat(String(v || '').replace(',', '.')); return isNaN(x) ? null : x; };
  const list = (j.ListaEESSPrecio || []).map(s => ({
    id: s.IDEESS,
    name: String(s['Rótulo'] || 'Gasolinera').trim(),
    address: String(s['Dirección'] || '').trim(),
    town: String(s.Localidad || s.Municipio || '').trim(),
    hours: s.Horario || '',
    lat: n(s.Latitud), lon: n(s['Longitud (WGS84)']),
    p95: n(s[FUEL_FIELDS['95']]), p98: n(s[FUEL_FIELDS['98']])
  })).filter(s => s.lat && s.lon && (s.p95 || s.p98));
  if (!list.length) throw httpError('El Ministerio no ha devuelto gasolineras', 502);
  const c = { at: Date.now(), date: j.Fecha || null, list };
  const fd = minDate(j.Fecha);
  if (fd && Date.now() - fd > 36 * 3600e3) c.stale = true;   // el Ministerio contesta pero con precios de hace días
  await env.DB.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').bind(ck, JSON.stringify(c)).run();
  return c;
}

async function userFuelType(env) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fuel_type'").first();
  return r ? r.v : (env.FUEL_TYPE || '95');
}

async function nearbyFuel(env, qs) {
  const type = qs.get('type') === '98' ? '98' : '95';
  if (qs.get('type')) await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fuel_type', ?)").bind(type).run(); // la que usas, para los precios automáticos
  let lat = parseFloat(qs.get('lat')), lon = parseFloat(qs.get('lon'));
  if (isNaN(lat) || isNaN(lon)) {
    const last = await env.DB.prepare("SELECT data FROM snapshots WHERE json_extract(data, '$.location.lat') IS NOT NULL ORDER BY ts DESC LIMIT 1").first();
    const loc = last && JSON.parse(last.data).location;
    if (!loc) throw httpError('No hay ubicación para buscar gasolineras', 400);
    lat = loc.lat; lon = loc.lon;
  }
  const radius = Math.min(30, Math.max(1, parseFloat(qs.get('radius')) || 10));
  const { date, list, stale } = await fuelStationsNear(env, lat, lon);
  const key = 'p' + type;
  const near = list.map(s => ({ ...s, km: round(distKm(lat, lon, s.lat, s.lon), 1), price: s[key] }))
    .filter(s => s.price && s.km <= radius);
  const byPrice = near.slice().sort((a, b) => a.price - b.price || a.km - b.km);
  const nearest = near.slice().sort((a, b) => a.km - b.km)[0] || null;
  const avg = near.length ? round(near.reduce((s, x) => s + x.price, 0) / near.length, 3) : null;
  const fav = await favStation(env, type, lat, lon);
  return { type, date, stale: !!stale, radius_km: radius, count: near.length, avg, nearest, stations: byPrice.slice(0, 12), fav };
}

// Gasolinera habitual: se muestra siempre con su precio de hoy, estés donde estés
async function favStation(env, type, lat, lon) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fav_station'").first();
  if (!row) return null;
  const f = JSON.parse(row.v);
  try {
    const { list } = await fuelStations(env, f.prov);
    const s = list.find(x => x.id === f.id);
    if (!s) return { ...f, missing: true };
    const key = 'p' + type;
    return { ...s, prov: f.prov, price: s[key], km: lat != null ? round(distKm(lat, lon, s.lat, s.lon), 1) : null };
  } catch (e) { return { ...f, missing: true }; }
}

async function setFavStation(env, b) {
  if (!b || !b.id) { await env.DB.prepare("DELETE FROM kv WHERE k = 'fav_station'").run(); return { fav: null }; }
  const lat = Number(b.lat), lon = Number(b.lon);
  const f = { id: String(b.id), name: String(b.name || '').slice(0, 60), town: String(b.town || '').slice(0, 60), lat, lon, prov: provincesNear(lat, lon, 1)[0] };
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('fav_station', ?)").bind(JSON.stringify(f)).run();
  return { fav: f };
}

async function currentOdo(env) {
  const r = await env.DB.prepare('SELECT odometer FROM snapshots ORDER BY ts DESC LIMIT 1').first();
  return r ? r.odometer : null;
}

function maintStatus(i, odo, now) {
  const out = { ...i, next_km: null, rem_km: null, next_date: null, rem_days: null, pct: 0, status: 'sin datos', summary: 'Pon cuándo se hizo por última vez' };
  const parts = [];
  if (i.interval_km && i.last_km != null) {
    out.next_km = i.last_km + i.interval_km;
    out.rem_km = odo != null ? Math.round(out.next_km - odo) : null;
    if (out.rem_km != null) {
      out.pct = Math.max(out.pct, 1 - out.rem_km / i.interval_km);
      parts.push(out.rem_km >= 0 ? `quedan ${fmt(out.rem_km)} km` : `pasado ${fmt(-out.rem_km)} km`);
    }
  }
  if (i.interval_months && i.last_date) {
    const d = new Date(i.last_date + 'T00:00:00Z');
    d.setUTCMonth(d.getUTCMonth() + i.interval_months);
    out.next_date = d.toISOString().slice(0, 10);
    out.rem_days = Math.round((d - now) / 86400e3);
    out.pct = Math.max(out.pct, 1 - out.rem_days / (i.interval_months * 30.4));
    parts.push(out.rem_days >= 0 ? `quedan ${out.rem_days} días` : `pasado ${-out.rem_days} días`);
  }
  if (parts.length) {
    const late = (out.rem_km != null && out.rem_km <= 0) || (out.rem_days != null && out.rem_days <= 0);
    const soon = (out.rem_km != null && out.rem_km <= 1000) || (out.rem_days != null && out.rem_days <= 30);
    out.status = late ? 'vencido' : soon ? 'pronto' : 'ok';
    out.summary = parts.join(' · ');
  }
  out.pct = Math.max(0, Math.min(1, out.pct));
  return out;
}

// km al día: media de los últimos 90 días
async function kmPerDay(env) {
  const now = Date.now();
  // 90 días (o lo que haya, mínimo 14): un viaje largo puntual no adelanta todas las fechas del taller
  const r = await env.DB.prepare('SELECT MIN(ts) t0, MIN(odometer) o0, MAX(odometer) o1 FROM snapshots WHERE ts > ? AND odometer IS NOT NULL').bind(now - 90 * 86400e3).first();
  if (!r || r.o0 == null) return null;
  const days = Math.max(14, (now - r.t0) / 86400e3);
  return round((r.o1 - r.o0) / days, 1);
}
// Vida del aceite: km por cada 1 % que baja, con los cambios de % vistos (hacen falta al menos 2)
async function oilRate(env) {
  const { results } = await env.DB.prepare("SELECT json_extract(data,'$.oil_life_pct') o, MIN(odometer) km FROM snapshots WHERE json_extract(data,'$.oil_life_pct') IS NOT NULL GROUP BY o ORDER BY km").all();
  if (results.length < 3) return null; // el primer % visto puede estar a medias
  const a = results[1], b = results[results.length - 1];
  const drop = a.o - b.o;
  return drop > 0 && b.km > a.km ? round((b.km - a.km) / drop, 0) : null;
}
function etaDate(days) { return days == null || !isFinite(days) ? null : new Date(Date.now() + days * 86400e3 + tzOff(Date.now())).toISOString().slice(0, 10); }

async function listMaint(env) {
  const odo = await currentOdo(env);
  const kpd = await kmPerDay(env);
  const oRate = await oilRate(env);
  const { results } = await env.DB.prepare('SELECT * FROM maintenance ORDER BY id').all();
  const now = Date.now();
  const order = { vencido: 0, pronto: 1, ok: 2, 'sin datos': 3 };
  const lastSnap = await env.DB.prepare('SELECT data FROM snapshots ORDER BY ts DESC LIMIT 1').first();
  const oilLife = lastSnap ? JSON.parse(lastSnap.data).oil_life_pct : null;
  const items = (await Promise.all(results.map(i => brakeWear(env, i, odo)))).map(i => {
    let o = maintStatus(i, odo, now);
    if (oilLife != null && /aceite/i.test(i.name)) {
      // El coche calcula la vida del aceite con cómo conduces: manda sobre los km fijos
      const st = oilLife <= 10 ? 'vencido' : oilLife <= 25 ? 'pronto' : 'ok';
      o = { ...o, pct: Math.max(o.pct || 0, 100 - oilLife), status: order[st] < order[o.status] ? st : o.status, oil_life: oilLife,
        summary: `Vida del aceite según el coche: ${oilLife} %` + (o.summary && o.status !== 'sin datos' ? ' · ' + o.summary : '') };
    }
    // Fecha estimada: lo que llegue antes, los km al ritmo de uso o la fecha fija
    let byKm = o.rem_km != null && kpd > 1 ? Math.max(0, o.rem_km / kpd) : null;
    if (o.oil_life != null && oRate && kpd > 1) { const k = Math.max(0, (o.oil_life - 10) * oRate); byKm = Math.min(byKm ?? Infinity, k / kpd); o.oil_km_left = Math.round(k); }
    const days = [byKm, o.rem_days].filter(x => x != null).reduce((a, b) => Math.min(a, b), Infinity);
    o.eta = isFinite(days) ? etaDate(days) : null;
    const orig = results.find(r => r.id === i.id);
    return { ...o, last_km: orig.last_km, last_date: orig.last_date };
  }).sort((a, b) => order[a.status] - order[b.status] || b.pct - a.pct);
  return { odometer: odo, km_per_day: kpd, oil_km_per_pct: oRate, items };
}

async function saveMaint(env, b) {
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw httpError('Ponle un nombre a la tarea', 400);
  const num = v => (v === '' || v == null ? null : Number(v));
  const ikm = num(b.interval_km), imo = num(b.interval_months), lkm = num(b.last_km);
  if ([ikm, imo, lkm].some(v => v !== null && !(v >= 0))) throw httpError('Hay algún número no válido', 400);
  if (!ikm && !imo) throw httpError('Pon cada cuántos km o meses se hace', 400);
  const ld = b.last_date && /^\d{4}-\d{2}-\d{2}$/.test(b.last_date) ? b.last_date : null;
  const notes = b.notes ? String(b.notes).slice(0, 300) : null;
  if (b.id) {
    await env.DB.prepare('UPDATE maintenance SET name=?, interval_km=?, interval_months=?, last_km=?, last_date=?, notes=? WHERE id=?')
      .bind(name, ikm, imo, lkm, ld, notes, b.id).run();
  } else {
    await env.DB.prepare('INSERT INTO maintenance (name, interval_km, interval_months, last_km, last_date, notes) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(name, ikm, imo, lkm, ld, notes).run();
  }
  return listMaint(env);
}

async function doneMaint(env, id) {
  const odo = await currentOdo(env);
  const today = new Date(Date.now() + tzOff(Date.now())).toISOString().slice(0, 10);
  await env.DB.prepare('UPDATE maintenance SET last_km = ?, last_date = ? WHERE id = ?').bind(odo, today, id).run();
  return listMaint(env);
}

async function deleteMaint(env, id) {
  await env.DB.prepare('DELETE FROM maintenance WHERE id = ?').bind(id).run();
  return listMaint(env);
}

// ---------- Avisos push (Web Push con VAPID, cifrado aes128gcm) ----------

const te = new TextEncoder();
const b64u = {
  enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: s => {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return Uint8Array.from(atob(s), ch => ch.charCodeAt(0));
  }
};
const concat = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

async function vapidKeys(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (row) {
    const v = JSON.parse(row.v);
    return { pub: v.pub, priv: await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
  }
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey));
  await env.DB.prepare("INSERT OR IGNORE INTO kv VALUES ('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
  const again = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  const v = JSON.parse(again.v);
  return { pub: v.pub, priv: await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']) };
}

async function encryptPush(sub, payload) {
  const uaPub = b64u.dec(sub.keys.p256dh);
  const auth = b64u.dec(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = (await hmac(prkKey, concat(te.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])))).slice(0, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(te.encode(payload), new Uint8Array([2]))));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  return concat(header, asPub, ct);
}

async function vapidAuth(env, endpoint) {
  const { pub, priv } = await vapidKeys(env);
  const h = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = b64u.enc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUSH_SUBJECT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, te.encode(h + '.' + p));
  return `vapid t=${h}.${p}.${b64u.enc(sig)}, k=${pub}`;
}

async function subscribe(env, sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
    throw httpError('Suscripción no válida', 400);
  }
  await env.DB.prepare('INSERT OR REPLACE INTO push_subs VALUES (?, ?, ?)')
    .bind(sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys }), Date.now()).run();
  return { ok: true };
}

// ---------- Qué avisos quieres y cuándo ----------
const NOTIF_CATS = {
  seguridad: { label: 'Seguridad: coche movido, arrancado de noche o abierto', re: /^(moved|guard|unlocked|open)$/, urgent: true },
  ruedas: { label: 'Ruedas: presión baja, pinchazo lento, frío', re: /^(tyre_|coldpress|anom-tyre|slow_)/ },
  gasolina: { label: 'Gasolina: reserva, precios, repostajes y consumo', re: /^(fuel_low|fav_price|refuel|anom-fuel)/ },
  bateria: { label: 'Batería', re: /^(batt_|anom-batt)/ },
  taller: { label: 'Taller y vencimientos (ITV, seguro…)', re: /^(maint|deadline|warm|short_trips)/ },
  resumenes: { label: 'Resúmenes: semana, mes, escapadas y circuito', re: /^(weekly|month|outing|circuit)/ },
  aparcamiento: { label: 'Tiempo de aparcamiento', re: /^parking/ },
  conexion: { label: 'Conexión con Ford', re: /^ford_down/ }
};
const notifCat = tag => Object.keys(NOTIF_CATS).find(k => NOTIF_CATS[k].re.test(String(tag || ''))) || null;
async function notifPrefs(env) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'notif_prefs'").first();
  const o = r ? JSON.parse(r.v) : {};
  return { off: Array.isArray(o.off) ? o.off : [], quiet: o.quiet || null, cats: Object.entries(NOTIF_CATS).map(([k, c]) => ({ k, label: c.label, urgent: !!c.urgent })) };
}
async function setNotifPrefs(env, b) {
  const off = (Array.isArray(b.off) ? b.off : []).filter(k => NOTIF_CATS[k]);
  const hhmmOk = x => /^\d{2}:\d{2}$/.test(String(x || ''));
  const quiet = b.quiet && hhmmOk(b.quiet.from) && hhmmOk(b.quiet.to) && b.quiet.from !== b.quiet.to ? { from: b.quiet.from, to: b.quiet.to } : null;
  await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('notif_prefs', ?)").bind(JSON.stringify({ off, quiet })).run();
  return notifPrefs(env);
}
function inQuiet(q, ts = Date.now()) {
  if (!q) return false;
  const d = new Date(ts + tzOff(ts)), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  const a = +q.from.slice(0, 2) * 60 + +q.from.slice(3), b = +q.to.slice(0, 2) * 60 + +q.to.slice(3);
  return a < b ? m >= a && m < b : m >= a || m < b;
}
// Lo que llegó en horas de "no molestar" se manda al terminar
async function flushQuietQueue(env) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'notif_queue'").first();
  if (!r) return;
  const pr = await notifPrefs(env);
  if (inQuiet(pr.quiet)) return;
  await env.DB.prepare("DELETE FROM kv WHERE k = 'notif_queue'").run();
  for (const n of JSON.parse(r.v)) await sendPushAll(env, { ...n, _queued: true });
}

async function sendPushAll(env, note) {
  if (note && note.tag !== 'test' && !note._queued) {
    const pr = await notifPrefs(env), cat = notifCat(note.tag);
    if (cat && pr.off.includes(cat)) return { sent: 0, skipped: 'off' };
    if (inQuiet(pr.quiet) && !(cat && NOTIF_CATS[cat].urgent) && !note.urgent) {
      const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'notif_queue'").first();
      const q = (r ? JSON.parse(r.v) : []).filter(x => x.tag !== note.tag);
      q.push(note);
      await env.DB.prepare("INSERT OR REPLACE INTO kv VALUES ('notif_queue', ?)").bind(JSON.stringify(q.slice(-10))).run();
      return { sent: 0, queued: true };
    }
  }
  if (note) delete note._queued;
  const { results } = await env.DB.prepare('SELECT endpoint, sub FROM push_subs').all();
  let sent = 0, failed = 0;
  for (const r of results) {
    const sub = JSON.parse(r.sub);
    try {
      const body = await encryptPush(sub, JSON.stringify(note));
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: note.urgent ? 'high' : 'normal',
          Authorization: await vapidAuth(env, sub.endpoint)
        },
        body
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(r.endpoint).run();
        failed++;
      } else if (res.ok) sent++;
      else { failed++; console.error('push', res.status, await res.text()); }
    } catch (e) { failed++; console.error('push', e); }
  }
  return { sent, failed, devices: results.length };
}

// ---------- Utilidades ----------

function round(v, d = 0) { const f = 10 ** d; return Math.round(v * f) / f; }
function fmt(v, d = 0) { return Number(v).toLocaleString('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d }); }
function clampInt(v, min, max, def) { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; }
function httpError(msg, status) { const e = new Error(msg); e.status = status; return e; }

function json(data, status = 200) {
  return cors(new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' }
  }));
}

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Headers', 'x-app-key, content-type');
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  return res;
}
