// GET /api/air-quality: el dato del banner. Es el IAS más alto de la red oficial del Valle de México en la última hora completa.
// Responde { hora, estacion, ias, categoria, color, contaminante, estaciones } y, si la API lo trae, { contingencia }.
//
// El IAS se calcula aquí, y no se toma `ias_numeric_value`, porque la API de aire todavía evalúa el PM10 con límites de PM2.5.
// Tabla y redondeo son los de map.smability.io (netlify/lib/visor/ias.js, repo airegptlivemap). Si cambia una, cambia la otra.
//
// AIR_QUALITY_API_URL se define en Netlify (Site settings → Environment). Ver netlify.toml.

const PREVIA_URL = 'https://map.smability.io/api/previa'; // red oficial en la hora anterior, ya con su IAS

// NOM-172-SEMARNAT-2023, límites desde enero de 2026: tope de Buena, Aceptable, Mala y Muy mala, en las unidades de la API.
// `paso` es el último decimal que pide la norma. El CO llega en ppm, aunque la API lo rotula ppb.
const LIMITES = {
  pm25: { nombre: 'PM2.5', dato: 'avg_12h', paso: 1, tope: [15, 25, 79, 130] },
  pm10: { nombre: 'PM10', dato: 'avg_12h', paso: 1, tope: [45, 50, 132, 213] },
  o3: { nombre: 'ozono', dato: 'avg_1h', paso: 1, tope: [58, 90, 135, 175] },
  no2: { nombre: 'NO2', dato: 'avg_1h', paso: 1, tope: [53, 106, 160, 213] },
  so2: { nombre: 'SO2', dato: 'avg_1h', paso: 1, tope: [35, 75, 185, 304] },
  co: { nombre: 'CO', dato: 'avg_8h', paso: 0.01, tope: [5, 9, 12, 16] },
};
const CATEGORIAS = [
  ['Buena', '#00E400'], ['Aceptable', '#FFFF00'], ['Mala', '#FF7E00'], ['Muy mala', '#FF0000'], ['Extremadamente mala', '#8F3F97'],
];
// Los datos de cada hora llegan por lotes. Antes del minuto 20 el índice puede salir falsamente bajo, así que se usa la hora anterior.
const ESPERA_MIN = 20;

// IAS de un contaminante. En la última categoría la norma no pone tope: `ias` es null y se muestra «más de 200».
function iasDe(k, v) {
  if (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) return null;
  const { paso, tope } = LIMITES[k], c = Math.round(Number(v) / paso + 1e-9) * paso;
  let i = tope.findIndex(t => c <= t + 1e-9);
  if (i < 0) i = 4;
  let ias = null;
  if (i < 4) {
    const a = i ? tope[i - 1] + paso : 0, n0 = i ? i * 50 + 1 : 0, n1 = i * 50 + 50;
    ias = Math.max(n0, Math.min(n1, Math.round(n0 + (n1 - n0) * (c - a) / (tope[i] - a) + 1e-9)));
  }
  return { k, ias, nivel: i, exceso: c / tope[3] };
}
const orden = r => (r.ias ?? 1000 + r.exceso);
const peor = lista => lista.filter(Boolean).reduce((a, b) => (!a || orden(b) > orden(a) ? b : a), null);

const iasEstacion = s => peor(Object.keys(LIMITES).map(k => iasDe(k, s.pollutants?.[k]?.[LIMITES[k].dato]?.value)));

function resumen(lista, hora) {
  const m = peor(lista);
  if (!m) return null;
  const [categoria, color] = CATEGORIAS[m.nivel];
  return { hora, estacion: m.nombre, ias: m.ias, categoria, color, contaminante: LIMITES[m.k].nombre, estaciones: lista.length };
}

// Epoch en segundos de una hora 'AAAA-MM-DD HH:MM' de la Ciudad de México.
const epoca = t => Date.parse(`${t.replace(' ', 'T')}:00-06:00`) / 1000;

async function pedir(url) {
  const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Respondió ${r.status}`);
  return r.json();
}

async function banner(url, ahora) {
  const data = await pedir(url);
  const oficiales = (data.stations || []).filter(s => s.device_type === 'reference');
  // `contingency` sale de los sensores; no quiere decir que la CAMe ya la haya declarado (el bot también lo coteja con la CAMe).
  const c = oficiales.find(s => s.contingency?.phase), contingencia = c && { fase: String(c.contingency.phase), estacion: c.station_name };
  const actuales = oficiales.filter(s => s.reading_status === 'current');
  const hora = actuales.length ? epoca(actuales[0].reading_time_UTC6) : null;
  let r = null;
  if (hora && ahora - hora < ESPERA_MIN * 60) {
    // Si la hora anterior no se puede leer, no se muestra un número que podría ser falso.
    try {
      const p = await pedir(`${PREVIA_URL}?h=${hora}`);
      const nombre = Object.fromEntries(oficiales.map(s => [s.station_id, s.station_name]));
      r = resumen(Object.entries(p.estaciones).filter(([id, e]) => e.nivel && e.max && nombre[id]).map(([id, e]) => {
        const v = e.valores.find(x => x.k === e.max).v; // el CO viene en ppb
        return { ...iasDe(e.max, e.max === 'co' ? v / 1000 : v), nombre: nombre[id] };
      }), p.hora);
    } catch (e) { console.error('Hora anterior:', e.message); }
  } else if (hora) {
    r = resumen(actuales.map(s => { const x = iasEstacion(s); return x && { ...x, nombre: s.station_name }; }).filter(Boolean), hora);
  }
  return { ...r, ...(contingencia && { contingencia }) };
}

const responde = (statusCode, cuerpo, cache = 'no-store') => ({
  statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': cache }, body: JSON.stringify(cuerpo),
});

exports.handler = async function (event) {
  const url = process.env.AIR_QUALITY_API_URL;
  if (!url) return responde(500, { error: 'AIR_QUALITY_API_URL not configured' });
  if (event.httpMethod !== 'GET') return responde(405, { error: 'Method Not Allowed' });
  try {
    return responde(200, await banner(url, Math.floor(Date.now() / 1000)), 'public, max-age=0, s-maxage=60, stale-while-revalidate=120');
  } catch (e) {
    console.error(e.message);
    return responde(502, { error: 'Failed to fetch air quality data' });
  }
};
Object.assign(exports, { iasDe, iasEstacion, banner });
