/**
 * Aptitud de producción de una masa (integridad SAP → Orbit).
 *
 * Un producto es PRODUCIBLE solo si cumple TODO:
 *   R1: existe en sap_articulos con activo = true.
 *   R2: sap_articulos.campos_incompletos vacío (dato maestro completo).
 *   R3: BOM con >= 2 materias primas distintas (no-empaque, cantidad > 0).
 *   R4: peso desde BOM > 0 → SUM(cantidad) de componentes grupo_sap = 181.
 *
 * Un solo producto no producible bloquea la MASA COMPLETA. El peso SIEMPRE sale
 * de la BOM sincronizada (nunca de sap_articulos.gramaje / SWeight1).
 *
 * Este es el ÚNICO lugar donde viven las reglas: aprobación, completar
 * Planificación, confirmar Pesaje, subdivisión y la defensa final de Empaque
 * (modo soloBOM) llaman a este helper — no se duplica la lógica.
 */

const db = require('../database/connection');

const GRUPO_SAP_MATERIA_PRIMA = 181;

// Debe coincidir con CAMPOS_MAESTRO_LABELS en frontend/src/pages/Planificacion/ListaMasas.tsx
const CAMPOS_MAESTRO_LABELS = {
  tamanio: 'tamaño',
  forma: 'forma',
  peso_masa_dividida: 'peso de masa dividida',
  multiplo_divisor: 'múltiplo divisor',
  sales_qty_per_pack: 'unidades por paquete',
  dias_vencimiento: 'días de vencimiento',
};

const MOTIVOS = {
  NO_EXISTE_O_INACTIVO: 'NO_EXISTE_O_INACTIVO',
  DATO_MAESTRO_INCOMPLETO: 'DATO_MAESTRO_INCOMPLETO',
  SIN_BOM: 'SIN_BOM',
  BOM_SIN_PESO: 'BOM_SIN_PESO',
};

const MOTIVO_TEXTO = {
  NO_EXISTE_O_INACTIVO: 'no existe o está inactivo en SAP',
  DATO_MAESTRO_INCOMPLETO: 'dato maestro incompleto en SAP',
  SIN_BOM: 'sin lista de materiales (BOM) válida en SAP',
  BOM_SIN_PESO: 'lista de materiales sin materias primas con peso',
};

const CIERRE_ACCION = 'Luego pulse "Sincronizar desde SAP".';

const accionPara = (motivo, camposIncompletos) => {
  switch (motivo) {
    case MOTIVOS.NO_EXISTE_O_INACTIVO:
      return 'Active el artículo en SAP (o retírelo de la orden de venta)';
    case MOTIVOS.DATO_MAESTRO_INCOMPLETO: {
      const campos = (camposIncompletos || []).map((c) => CAMPOS_MAESTRO_LABELS[c] || c).join(', ');
      return `Complete en SAP el dato maestro: ${campos || 'campos pendientes'}`;
    }
    case MOTIVOS.SIN_BOM:
      return 'Cree en SAP la lista de materiales con al menos dos materias primas (por ejemplo harina y agua)';
    case MOTIVOS.BOM_SIN_PESO:
      return 'Agregue en SAP las materias primas con su cantidad (peso) a la lista de materiales';
    default:
      return 'Corrija el dato en SAP';
  }
};

/**
 * Evalúa R1-R4 con UNA sola consulta para una o varias masas.
 * @param {Array<number|string>} masaIds
 * @param {object} queryable  db o client de transacción (debe tener .query)
 * @param {object} [opts]
 * @param {boolean} [opts.soloBOM=false]  solo R3/R4 (defensa final de Empaque)
 * @param {number[]} [opts.productoIds]   limita a estos productos_por_masa.id
 * @returns {Promise<Map<number,{apta:boolean, bloqueantes:Array}>>} clave: masa_id
 */
const validarAptitudMasas = async (masaIds, queryable = db, opts = {}) => {
  const { soloBOM = false, productoIds = null } = opts;
  const ids = masaIds.map(Number);

  const { rows } = await queryable.query(
    `SELECT pm.masa_id,
            pm.id AS producto_masa_id,
            pm.sap_item_code,
            pm.producto_nombre,
            sa.item_code IS NOT NULL AND COALESCE(sa.activo, false) AS existe_activo,
            COALESCE(sa.campos_incompletos, '{}'::text[]) AS campos_incompletos,
            COALESCE(b.n_materias_primas, 0) AS n_materias_primas,
            COALESCE(b.kg_peso, 0) AS kg_peso
     FROM productos_por_masa pm
     LEFT JOIN sap_articulos sa ON sa.item_code = pm.sap_item_code
     LEFT JOIN LATERAL (
       SELECT COUNT(DISTINCT c.item_code_comp)
                FILTER (WHERE COALESCE(c.es_empaque, false) = false AND c.cantidad > 0) AS n_materias_primas,
              COALESCE(SUM(c.cantidad) FILTER (WHERE c.grupo_sap = ${GRUPO_SAP_MATERIA_PRIMA}), 0) AS kg_peso
       FROM sap_bom_componentes c
       WHERE c.item_code_padre = pm.sap_item_code
     ) b ON true
     WHERE pm.masa_id = ANY($1::int[])
       AND ($2::int[] IS NULL OR pm.id = ANY($2::int[]))
     ORDER BY pm.masa_id, pm.id`,
    [ids, productoIds]
  );

  const resultado = new Map(ids.map((id) => [id, { apta: true, bloqueantes: [] }]));
  for (const r of rows) {
    const motivos = [];
    if (!soloBOM) {
      if (!r.sap_item_code || !r.existe_activo) motivos.push(MOTIVOS.NO_EXISTE_O_INACTIVO);
      else if ((r.campos_incompletos || []).length > 0) motivos.push(MOTIVOS.DATO_MAESTRO_INCOMPLETO);
    }
    if (parseInt(r.n_materias_primas, 10) < 2) motivos.push(MOTIVOS.SIN_BOM);
    else if (!(parseFloat(r.kg_peso) > 0)) motivos.push(MOTIVOS.BOM_SIN_PESO);

    if (motivos.length === 0) continue;
    const acciones = motivos.map((m) => accionPara(m, r.campos_incompletos));
    const entrada = resultado.get(Number(r.masa_id));
    entrada.apta = false;
    entrada.bloqueantes.push({
      producto_masa_id: r.producto_masa_id,
      sap_item_code: r.sap_item_code,
      producto_nombre: r.producto_nombre,
      motivos,
      campos_incompletos: r.campos_incompletos || [],
      accion: `${acciones.join('. ')}. ${CIERRE_ACCION}`,
    });
  }
  return resultado;
};

/** Una sola masa: mismas reglas, mismo resultado ({apta, bloqueantes}). */
const validarAptitudMasa = async (masaId, queryable = db, opts = {}) => {
  const mapa = await validarAptitudMasas([masaId], queryable, opts);
  return mapa.get(Number(masaId));
};

const describirBloqueantes = (bloqueantes) =>
  bloqueantes
    .map((b) => `${b.producto_nombre || '(sin nombre)'} [${b.sap_item_code || 'sin código'}]: ` +
      `${b.motivos.map((m) => MOTIVO_TEXTO[m] || m).join(' y ')}. ${b.accion}`)
    .join(' | ');

/**
 * Lanza Error 400 (con .bloqueantes) si la masa no es apta. Pensado para los
 * puntos de control ANTES de Pesaje: debe llamarse antes de cualquier escritura.
 */
const exigirAptitudMasa = async (masaId, queryable = db) => {
  const { apta, bloqueantes } = await validarAptitudMasa(masaId, queryable);
  if (apta) return;
  const err = new Error(
    `No se puede continuar: la masa tiene producto(s) que no se pueden producir. ${describirBloqueantes(bloqueantes)}`
  );
  err.statusCode = 400;
  err.bloqueantes = bloqueantes;
  throw err;
};

/**
 * Variante para controladores que responden directo: si la masa NO es apta,
 * responde 400 (con .bloqueantes) y devuelve true — quien llama debe hacer return.
 */
const bloquearSiNoApta = async (masaId, res, queryable = db) => {
  const { apta, bloqueantes } = await validarAptitudMasa(masaId, queryable);
  if (apta) return false;
  res.status(400).json({
    success: false,
    message: `No se puede continuar: la masa tiene producto(s) que no se pueden producir. ${describirBloqueantes(bloqueantes)}`,
    bloqueantes,
  });
  return true;
};

module.exports = {
  validarAptitudMasa,
  validarAptitudMasas,
  exigirAptitudMasa,
  bloquearSiNoApta,
  describirBloqueantes,
  CAMPOS_MAESTRO_LABELS,
  MOTIVOS,
};
