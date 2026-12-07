// ------------------------------------------------------------------
// EXTRAER EL AMB DEL GTFS DE T-MOBILITAT (07/12/2026)
//
// El 07/12/2026 el AMB cerró su GTFS de siempre
// (www.ambmobilitat.cat/OpenData/google_transit.zip da 401) y su tiempo
// real (trips.bin da 404). Los mismos datos están ahora en el portal de
// datos abiertos de T-mobilitat (ATM), que junta TODOS los operadores de
// Cataluña en un solo GTFS. Allí cada código lleva delante la fuente:
// "AMB_129" (línea 87), "AMB_000852" (parada), "AMB_129.20.1.2.34" (viaje).
//
// Este script coge solo lo del AMB y le quita el "AMB_" de delante, para
// que quede EXACTAMENTE con los códigos de antes: así procesar.js, la app
// y los datos ya guardados siguen sirviendo sin tocar nada.
//
// Además guarda datos/rt_viajes.json: para cada viaje, sus paradas en
// orden y la hora de salida. El tiempo real de T-mobilitat solo dice
// "parada número 14 del viaje" (sin el código de la parada), y con esta
// tabla el Worker vuelve a poner el código, como hacía el trips.bin del AMB.
//
// Uso: node scripts/extraer-amb.js <carpeta GTFS T-mobilitat> <carpeta salida GTFS AMB> <carpeta datos>
// ------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const [ENTRADA, SALIDA, DATOS] = process.argv.slice(2);
if (!ENTRADA || !SALIDA || !DATOS) { console.error('Faltan carpetas'); process.exit(1); }
fs.mkdirSync(SALIDA, { recursive: true });
fs.mkdirSync(DATOS, { recursive: true });

const PREFIJO = 'AMB_';

// Separa una línea CSV respetando comillas.
function partir(linea) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (q) {
      if (c === '"') { if (linea[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
function unir(campos) {
  return campos.map((v) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v)).join(',');
}

// Columnas que son códigos (llevan el prefijo de la fuente).
const CODIGOS = new Set(['agency_id', 'route_id', 'trip_id', 'service_id', 'shape_id', 'stop_id',
  'parent_station', 'block_id', 'from_stop_id', 'to_stop_id', 'from_route_id', 'to_route_id',
  'from_trip_id', 'to_trip_id', 'level_id', 'zone_id']);
const sinPrefijo = (v) => (v && v.startsWith(PREFIJO) ? v.slice(PREFIJO.length) : v);

// Copia un archivo quedándose con las filas del AMB. clave = columna que decide.
async function filtrar(nombre, clave, alLeer) {
  const origen = path.join(ENTRADA, nombre);
  if (!fs.existsSync(origen)) { console.log('  (no hay ' + nombre + ')'); return 0; }
  const rl = readline.createInterface({ input: fs.createReadStream(origen, 'utf8'), crlfDelay: Infinity });
  const sal = fs.createWriteStream(path.join(SALIDA, nombre), 'utf8');
  let cab = null, iClave = -1, n = 0;
  for await (let linea of rl) {
    if (!cab) {
      linea = linea.replace(/^\uFEFF/, '');
      cab = partir(linea);
      iClave = cab.indexOf(clave);
      sal.write(linea + '\n');
      continue;
    }
    if (!linea) continue;
    // Atajo rápido: la mayoría de filas no son del AMB.
    if (iClave === 0 && !linea.startsWith(PREFIJO) && !linea.startsWith('"' + PREFIJO)) continue;
    const c = partir(linea);
    if (!(c[iClave] || '').startsWith(PREFIJO)) continue;
    for (let i = 0; i < c.length; i++) if (CODIGOS.has(cab[i])) c[i] = sinPrefijo(c[i]);
    if (alLeer) alLeer(cab, c);
    sal.write(unir(c) + '\n');
    n++;
  }
  await new Promise((r) => sal.end(r));
  console.log('  ' + nombre + ': ' + n + ' filas del AMB');
  return n;
}

(async () => {
  console.log('Extrayendo el AMB de ' + ENTRADA);
  await filtrar('agency.txt', 'agency_id');
  const nLineas = await filtrar('routes.txt', 'route_id');
  await filtrar('trips.txt', 'trip_id');
  await filtrar('calendar.txt', 'service_id');
  await filtrar('calendar_dates.txt', 'service_id');
  await filtrar('shapes.txt', 'shape_id');
  await filtrar('stops.txt', 'stop_id');
  await filtrar('frequencies.txt', 'trip_id');

  // stop_times: además se apunta, por viaje, la lista de paradas en orden.
  const viajes = new Map(); // trip -> [[seq, stop, hora]]
  await filtrar('stop_times.txt', 'trip_id', (cab, c) => {
    const t = c[cab.indexOf('trip_id')];
    if (!viajes.has(t)) viajes.set(t, []);
    viajes.get(t).push([Number(c[cab.indexOf('stop_sequence')]), c[cab.indexOf('stop_id')], c[cab.indexOf('departure_time')] || c[cab.indexOf('arrival_time')]]);
  });

  // feed_info: se copia tal cual (es de todo el portal, solo sirve de fecha).
  const fi = path.join(ENTRADA, 'feed_info.txt');
  if (fs.existsSync(fi)) fs.copyFileSync(fi, path.join(SALIDA, 'feed_info.txt'));

  if (nLineas < 50) { console.error('Demasiado pocas líneas del AMB (' + nLineas + '): algo ha cambiado, no se sigue'); process.exit(1); }

  // rt_viajes.json compacto y rápido de leer para el Worker (tiene muy poco
  // tiempo de cálculo por petición):
  //   p: [ [seqs...], [paradas...] ]  patrones (muchos viajes repiten paradas)
  //   t: viajes ordenados, separados por tabulador (se buscan por mitades)
  //   i: patrón de cada viaje, separados por comas
  //   h: hora de salida de cada viaje, separadas por tabulador
  const patrones = []; const indice = new Map(); const filas = [];
  for (const [t, lista] of viajes) {
    lista.sort((a, b) => a[0] - b[0]);
    const seqs = lista.map((x) => x[0]); const stops = lista.map((x) => x[1]);
    const k = seqs.join(',') + '|' + stops.join(',');
    let i = indice.get(k);
    if (i === undefined) { i = patrones.length; patrones.push([seqs, stops]); indice.set(k, i); }
    filas.push([t, i, lista[0][2] || '']);
  }
  filas.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  fs.writeFileSync(path.join(DATOS, 'rt_viajes.json'), JSON.stringify({
    p: patrones,
    t: filas.map((f) => f[0]).join('\t'),
    i: filas.map((f) => f[1]).join(','),
    h: filas.map((f) => f[2]).join('\t'),
  }));
  console.log('rt_viajes.json: ' + filas.length + ' viajes, ' + patrones.length + ' patrones de paradas');
})().catch((e) => { console.error(e); process.exit(1); });
