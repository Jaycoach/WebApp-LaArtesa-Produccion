/**
 * Saneamiento de errores de SAP Service Layer (axios).
 *
 * Un error de axios arrastra config.data (el body del request, con Password en /Login),
 * config.headers (Cookie B1SESSION, Authorization), request y response.headers (Set-Cookie).
 * Nada de eso debe llegar a logs, volcados de Node ni a otros módulos: esta es la única
 * puerta por la que un error de SAP sale del servicio.
 */

const MAX_MENSAJE = 500;
const PARAM_SENSIBLE = /^(pass(word)?|pwd|token|secret|session(id)?|b1session|key|api[_-]?key|auth(orization)?)$/i;

/**
 * URL sin credenciales: sin usuario:clave@ y con el valor de parámetros sensibles enmascarado.
 * Si no se puede interpretar, no se devuelve la cadena original (podría contener credenciales).
 */
function limpiarUrl(baseURL, url) {
  try {
    const esAbsoluta = /^[a-z][a-z0-9+.-]*:\/\//i.test(url || '');
    const completa = esAbsoluta
      ? url
      : `${(baseURL || '').replace(/\/+$/, '')}/${(url || '').replace(/^\/+/, '')}`;
    const u = new URL(completa, 'http://invalid.local');
    u.username = '';
    u.password = '';
    Array.from(u.searchParams.keys()).forEach((k) => {
      if (PARAM_SENSIBLE.test(k)) u.searchParams.set(k, '***');
    });
    return baseURL || esAbsoluta ? u.toString() : `${u.pathname}${u.search}`;
  } catch (e) {
    return '[url no interpretable]';
  }
}

/**
 * Resumen seguro de un error de SAP.
 * CONEXION = SAP no llegó a responder (transporte); NEGOCIO = SAP respondió con un error.
 * @returns {{metodo, url, codigo, http_status, mensaje_sap, clasificacion}}
 */
function sanitizeSapError(err) {
  if (err && err.sap && err.sap.clasificacion) return err.sap; // ya saneado
  const cfg = (err && (err.config || (err.response && err.response.config))) || {};
  const resp = err && err.response;
  const data = resp && resp.data;
  const sapMsg = data && data.error && data.error.message
    && (data.error.message.value || (typeof data.error.message === 'string' ? data.error.message : null));
  const mensaje = sapMsg || (resp && resp.statusText) || (err && err.message) || null;
  return {
    metodo: cfg.method ? String(cfg.method).toUpperCase() : null,
    url: cfg.url || cfg.baseURL ? limpiarUrl(cfg.baseURL, cfg.url) : null,
    codigo: (err && err.code) || null,
    http_status: resp && resp.status != null ? resp.status : null,
    mensaje_sap: mensaje ? String(mensaje).slice(0, MAX_MENSAJE) : null,
    clasificacion: resp ? 'NEGOCIO' : 'CONEXION',
  };
}

/**
 * Error nuevo y limpio para propagar fuera del servicio. Conserva lo que consumen los
 * llamadores (message, code, stack, response.status/statusText/data) y la ausencia de
 * `response` en fallas de transporte (la lógica de reintentos depende de eso).
 * Nunca copia config, request ni response.headers.
 */
function toSafeSapError(err) {
  if (!err || typeof err !== 'object') return err;
  if (err.sap && !err.config && !err.request) return err; // ya saneado
  const safe = new Error(err.message);
  safe.name = err.name || 'Error';
  if (err.stack) safe.stack = err.stack;
  if (err.code !== undefined) safe.code = err.code;
  if (err.response) {
    safe.response = {
      status: err.response.status,
      statusText: err.response.statusText,
      data: err.response.data,
    };
  }
  safe.sap = sanitizeSapError(err);
  return safe;
}

/**
 * Para pasar a logger.*: si es un error de axios/SAP devuelve el resumen seguro;
 * cualquier otro valor (errores de DB, textos, etc.) se devuelve sin tocar.
 */
function sanitizeForLog(valor) {
  if (!valor || typeof valor !== 'object') return valor;
  const pareceAxios = valor.isAxiosError || valor.config || valor.request
    || (valor.response && (valor.response.config || valor.response.headers));
  if (!(valor.sap && valor.sap.clasificacion) && !pareceAxios) return valor;
  const resumen = sanitizeSapError(valor);
  // `message` hace que winston lo anexe al texto del log (la consola solo imprime info.message).
  return { ...resumen, message: resumen.mensaje_sap };
}

module.exports = { sanitizeSapError, toSafeSapError, sanitizeForLog };
