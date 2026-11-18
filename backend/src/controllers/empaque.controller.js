/**
 * empaque.controller.js — ARTESA
 * Módulo de empaque con:
 * - Vista consolidada por OV (todas las sub-masas juntas)
 * - Costeo final completo (MP + MO + empaque + indirecto)
 * - Salida SAP de materiales de empaque (GoodsIssues)
 * - Datos para etiqueta INVIMA
 */
const db = require('../database/connection');
const logger = require('../utils/logger');
const { validarAptitudMasa } = require('../services/aptitud.service');

const MSG_SIN_PESO_COSTO = 'Producto(s) sin peso/costo válido: requiere corrección de datos por el administrador del sistema antes de enviar a SAP';
const MSG_SIN_BOM_VALIDA = 'Producto(s) sin lista de materiales válida en SAP: la lista debe crearse en SAP y sincronizarse; luego el administrador del sistema corrige los datos antes de enviar a SAP';
const LIMITE_COMMENTS_SAP = 254; // OIGN.Comments (nvarchar 254)

// ── helper: obtener config ───────────────────────────────────────────────────
const getCfg = async (clave) => {
  const r = await db.query(`SELECT valor FROM configuracion_sistema WHERE clave = $1`, [clave]);
  return parseFloat(r.rows[0]?.valor || '0');
};

// ── helper: repartir MP/MO/indirecto por peso REALMENTE producido ───────────
// Reemplaza el reparto anterior por kilos_programados (planificado) — ahora
// MP, MO e indirecto se prorratean por el peso real de cada producto
// (uds_empacadas × gramaje_unitario — la BOM de SAP es POR PAQUETE, así que
// gramaje_unitario ya son g por paquete y NO se multiplica por panes), coherente
// con el costo de empaque que ya se calculaba por consumo real. Usada tanto
// para persistir costo_unitario_final en productos_por_masa (paso 8) como
// para el UnitPrice enviado a SAP en InventoryGenEntries (paso 10) — antes
// eran dos copias de la misma fórmula que podían desincronizarse.
const calcularCostosPorProducto = (prodsRows, costoMPTotal, costoMOTotal, costoIndirectoTotal) => {
  const pesos = prodsRows.map((p) => {
    const uds = parseInt(p.uds_empacadas || 0);
    if (uds <= 0) return 0;
    // gramaje_unitario = g por PAQUETE (SUM grupo 181 de la BOM × 1000), uds = paquetes:
    // el peso es uds × gramaje_unitario. Los panes por paquete solo sirven para pasar
    // de paquetes a panes (costo por pan, abajo), nunca para el peso.
    const gramaje = parseFloat(p.gramaje_unitario || 0);
    return uds * gramaje;
  });
  const pesoTotalProducido = pesos.reduce((s, w) => s + w, 0);

  if (pesoTotalProducido <= 0) {
    logger.warn('calcularCostosPorProducto: peso_total_producido = 0 (ningún producto con unidades empacadas) — MP/MO/indirecto quedan en 0 para todos los productos.');
  }

  const costoMPPorGramo = pesoTotalProducido > 0 ? costoMPTotal / pesoTotalProducido : 0;

  const resultados = new Map();
  prodsRows.forEach((prod, i) => {
    const pesoProducidoProd = pesos[i];
    const proporcion = pesoTotalProducido > 0 ? pesoProducidoProd / pesoTotalProducido : 0;
    const mpProd = costoMPPorGramo * pesoProducidoProd;
    const moProd = costoMOTotal * proporcion;
    const indirectoProd = costoIndirectoTotal * proporcion;
    const empaqueProd = prod._costo_empaque || 0; // costo real por BOM — no se toca
    const totalProd = mpProd + moProd + empaqueProd + indirectoProd;

    const udsEmpacadas = parseInt(prod.uds_empacadas || 0);
    const panesUd = parseInt(prod.unidades_pan_por_paquete || 1);
    const unitarioProd = udsEmpacadas > 0 ? totalProd / udsEmpacadas : 0;
    const panUnitProd = (udsEmpacadas * panesUd) > 0
      ? totalProd / (udsEmpacadas * panesUd) : 0;

    resultados.set(prod.id, {
      pesoProducidoProd, mpProd, moProd, indirectoProd, empaqueProd,
      totalProd, unitarioProd, panUnitProd,
    });
  });
  return resultados;
};

// ── GET /api/empaque/ov/:docNum ──────────────────────────────────────────────
// Vista consolidada por número de OV SAP
exports.getEmpaqueByOV = async (req, res) => {
  try {
    const { docNum } = req.params;

    // 1. Encontrar masas padre que tengan productos de esta OV
    const masaR = await db.query(
      `SELECT DISTINCT mp.id, mp.codigo_masa, mp.tipo_masa, mp.nombre_masa,
              mp.estado, mp.fase_actual, mp.fue_subdividida,
              mp.fecha_produccion, mp.total_kilos_con_merma
       FROM masas_produccion mp
       JOIN productos_por_masa ppm ON ppm.masa_id = mp.id
       WHERE ppm.sap_doc_num = $1
         AND (mp.fue_subdividida = true OR mp.es_subdivision = false)
       ORDER BY mp.id`,
      [docNum]
    );

    if (!masaR.rows.length)
      return res.status(404).json({ success: false, message: `OV ${docNum} no encontrada` });

    const resultadoOVs = [];

    for (const masaPadre of masaR.rows) {
      // 2. Obtener sub-masas (o la masa misma si no fue subdividida)
      const subMasasR = await db.query(
        `SELECT mp.id, mp.codigo_masa, mp.tipo_masa, mp.total_kilos_con_merma,
                mp.costo_mo_total,
                pf_h.estado AS estado_horneado,
                pf_e.estado AS estado_empaque,
                re.sap_doc_entry_entrada, re.sap_doc_num_entrada,
                re.sap_doc_entry_salida, re.sap_doc_num_salida
         FROM masas_produccion mp
         LEFT JOIN progreso_fases pf_h ON pf_h.masa_id = mp.id AND pf_h.fase = 'HORNEADO'
         LEFT JOIN progreso_fases pf_e ON pf_e.masa_id = mp.id AND pf_e.fase = 'EMPAQUE'
         LEFT JOIN registros_empaque re ON re.masa_id = mp.id
         WHERE (mp.id = $1 OR mp.masa_padre_id = $1)
           AND mp.estado != 'SUBDIVIDIDA'
         ORDER BY mp.codigo_masa`,
        [masaPadre.id]
      );

      const subMasas = subMasasR.rows;
      const todasHorneadas = subMasas.every(s => s.estado_horneado === 'COMPLETADA');
      const totalKg = subMasas.reduce((s, m) => s + parseFloat(m.total_kilos_con_merma || 0), 0);

      // 3. Productos de esta OV
      const productosR = await db.query(
        `SELECT ppm.id, ppm.masa_id, ppm.sap_item_code, ppm.producto_nombre,
                ppm.presentacion, ppm.gramaje_unitario,
                ppm.unidades_pedidas, ppm.unidades_programadas,
                COALESCE(ppm.unidades_ajustadas, ppm.unidades_programadas) AS unidades_ajustadas,
                COALESCE(ppm.unidades_producidas, 0) AS unidades_producidas,
                COALESCE(ppm.unidades_faltantes, 0) AS unidades_faltantes,
                ppm.costo_mp_total_prod,
                ppm.costo_mo_total, ppm.costo_empaque_total,
                ppm.costo_indirecto_total, ppm.costo_total_final, ppm.costo_unitario_final,
                ppm.sap_doc_num,
                ed.id AS detalle_id, ed.unidades_empacadas, ed.unidades_merma,
                re.id AS empaque_id, re.estado AS empaque_estado, re.fecha_vencimiento
         FROM productos_por_masa ppm
         LEFT JOIN registros_empaque re ON re.masa_id = ppm.masa_id
         LEFT JOIN empaque_detalles ed ON ed.empaque_id = re.id AND ed.producto_masa_id = ppm.id
         WHERE ppm.sap_doc_num = $1
           AND (ppm.masa_id = $2 OR ppm.masa_id IN (
             SELECT id FROM masas_produccion WHERE masa_padre_id = $2 AND estado != 'SUBDIVIDIDA'
           ))
         ORDER BY ppm.masa_id, ppm.producto_nombre`,
        [docNum, masaPadre.id]
      );

      // 4. Materiales de empaque del BOM
      const itemCodes = [...new Set(productosR.rows.map(p => p.sap_item_code).filter(Boolean))];
      let materialesEmpaque = [];
      if (itemCodes.length) {
        const matR = await db.query(
          `SELECT sbc.item_code_padre, sbc.item_code_comp, sbc.item_name_comp,
                  sbc.cantidad AS cantidad_por_unidad, sbc.uom,
                  COALESCE(sim.costo_unitario, 0) AS precio_unitario,
                  COALESCE(sim.stock_almp, 0) AS stock_disponible
           FROM sap_bom_componentes sbc
           LEFT JOIN sap_inventario_mp sim ON sim.item_code = sbc.item_code_comp
           WHERE sbc.item_code_padre = ANY($1) AND sbc.es_empaque = true
           ORDER BY sbc.item_code_padre, sbc.item_code_comp`,
          [itemCodes]
        );
        materialesEmpaque = matR.rows;
      }

      // 5. Costo MO total de todas las sub-masas
      const moR = await db.query(
        `SELECT COALESCE(SUM(costo_calculado),0) AS total
         FROM registros_mano_obra
         WHERE masa_id = ANY($1)`,
        [subMasas.map(s => s.id)]
      );
      const costoMOTotal = parseFloat(moR.rows[0].total);

      // 6. Calcular costo empaque estimado
      let costoEmpaqueEstimado = 0;
      for (const prod of productosR.rows) {
        const mats = materialesEmpaque.filter(m => m.item_code_padre === prod.sap_item_code);
        for (const mat of mats) {
          costoEmpaqueEstimado +=
            parseFloat(mat.cantidad_por_unidad) *
            parseFloat(mat.precio_unitario) *
            parseInt(prod.unidades_ajustadas || 0);
        }
      }

      // 7. Costo indirecto estimado
      const costoIndPorKg = await getCfg('costo_indirecto_por_kg');
      const costoDepPorKg = await getCfg('costo_depreciacion_por_kg');
      const costoIndirectoEstimado = (costoIndPorKg + costoDepPorKg) * totalKg;

      // 8. Costo MP total consolidado
      const costoMPTotal = productosR.rows.reduce(
        (s, p) => s + parseFloat(p.costo_mp_total_prod || 0), 0
      );

      resultadoOVs.push({
        masa_padre: {
          id: masaPadre.id,
          codigo: masaPadre.codigo_masa,
          tipo: masaPadre.tipo_masa,
          fecha_produccion: masaPadre.fecha_produccion,
          total_kg: totalKg,
        },
        sub_masas: subMasas,
        todas_horneadas: todasHorneadas,
        productos: productosR.rows,
        materiales_empaque: materialesEmpaque,
        resumen_costos: {
          costo_mp:        costoMPTotal,
          costo_mo:        costoMOTotal,
          costo_empaque:   costoEmpaqueEstimado,
          costo_indirecto: costoIndirectoEstimado,
          costo_total:     costoMPTotal + costoMOTotal + costoEmpaqueEstimado + costoIndirectoEstimado,
        },
      });
    }

    res.json({ success: true, data: resultadoOVs, doc_num: docNum });
  } catch (error) {
    logger.error('Error getEmpaqueByOV:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /api/empaque/:masaId ─────────────────────────────────────────────────
// Compatibilidad con flujo anterior
exports.getEmpaqueInfo = async (req, res) => {
  try {
    const { masaId } = req.params;
    const masaR = await db.query(
      `SELECT mp.id, mp.uuid, mp.codigo_masa, mp.tipo_masa, mp.nombre_masa,
              mp.estado, mp.fase_actual, mp.lote_produccion, mp.fecha_produccion,
              rh.fecha_vencimiento_sugerida,
              pf_e.estado AS estado_empaque,
              pf_e.datos_fase AS empaque_datos_fase
       FROM masas_produccion mp
       LEFT JOIN registros_horneado rh ON rh.masa_id = mp.id
       LEFT JOIN progreso_fases pf_e ON pf_e.masa_id = mp.id AND pf_e.fase = 'EMPAQUE'
       WHERE mp.id = $1
       ORDER BY rh.fecha_registro DESC
       LIMIT 1`,
      [masaId]
    );
    if (!masaR.rows.length)
      return res.status(404).json({ success: false, message: 'Masa no encontrada' });

    const productosR = await db.query(
      `SELECT id, sap_item_code, producto_codigo, producto_nombre, presentacion,
              gramaje_unitario, unidades_pedidas, unidades_programadas,
              COALESCE(unidades_ajustadas, unidades_programadas) AS unidades_ajustadas,
              COALESCE(unidades_producidas, 0) AS unidades_producidas,
              COALESCE(cantidad_divisiones, 0) AS cantidad_divisiones,
              COALESCE(unidades_excedente, 0) AS unidades_excedente,
              division_completada,
              sap_doc_entry, sap_doc_num,
              COALESCE(unidades_por_paquete, 1) AS unidades_por_paquete,
              COALESCE(unidades_pan_por_paquete, 1) AS unidades_pan_por_paquete,
              costo_mp_total_prod, costo_unitario_final, costo_pan_unitario
       FROM productos_por_masa WHERE masa_id = $1 ORDER BY producto_nombre`,
      [masaId]
    );

    // Heredar sap_doc_num del padre si es sub-masa y productos sin OV
    const masaInfo = masaR.rows[0];
    let productos = productosR.rows;
    const masaPadreR = await db.query(
      `SELECT masa_padre_id, es_subdivision FROM masas_produccion WHERE id = $1`, [masaId]
    );
    const { masa_padre_id, es_subdivision } = masaPadreR.rows[0] || {};
    if (es_subdivision && masa_padre_id) {
      const padreProdsR = await db.query(
        `SELECT sap_item_code, sap_doc_num, sap_doc_entry
         FROM productos_por_masa WHERE masa_id = $1`, [masa_padre_id]
      );
      const mapaDoc = {};
      for (const pp of padreProdsR.rows) {
        if (pp.sap_item_code) mapaDoc[pp.sap_item_code] = {
          sap_doc_num: pp.sap_doc_num,
          sap_doc_entry: pp.sap_doc_entry,
        };
      }
      productos = productos.map(p => ({
        ...p,
        sap_doc_num:   p.sap_doc_num   || mapaDoc[p.sap_item_code]?.sap_doc_num   || null,
        sap_doc_entry: p.sap_doc_entry || mapaDoc[p.sap_item_code]?.sap_doc_entry || null,
      }));
    }

    // Leer unidades horneadas por producto directamente del registro — dato ingresado por el usuario
    const horneadoConProd = await db.query(
      `SELECT unidades_terminadas, unidades_terminadas_por_producto
       FROM registros_horneado WHERE masa_id = $1
       ORDER BY fecha_registro DESC LIMIT 1`,
      [masaId]
    );
    const unidades_terminadas_total = horneadoConProd.rows[0]?.unidades_terminadas || null;
    const udsTerminadasPorProd = horneadoConProd.rows[0]?.unidades_terminadas_por_producto || {};
    productos = productos.map(p => ({
      ...p,
      unidades_terminadas_horneado: udsTerminadasPorProd[String(p.id)] ?? null,
    }));

    const registroR = await db.query(
      `SELECT id, fecha_vencimiento, estado,
              sap_doc_entry_entrada, sap_doc_num_entrada, sap_error_entrada,
              sap_doc_entry_salida, sap_doc_num_salida, sap_error_salida
       FROM registros_empaque WHERE masa_id = $1 LIMIT 1`,
      [masaId]
    );

    // Materiales de alistamiento (BOM empaque)
    const itemCodesProd = [...new Set(productos.map(p => p.sap_item_code).filter(Boolean))];
    let materiales_alistamiento = [];
    if (itemCodesProd.length) {
      const matR = await db.query(
        `SELECT sbc.item_code_comp AS item_code, sbc.item_code_padre,
                sbc.item_name_comp AS nombre,
                sbc.uom, sbc.cantidad AS cantidad_por_unidad,
                COALESCE(sim.costo_unitario, 0) AS precio_unitario,
                COALESCE(sim.stock_almp, 0) AS stock_disponible
         FROM sap_bom_componentes sbc
         LEFT JOIN sap_inventario_mp sim ON sim.item_code = sbc.item_code_comp
         WHERE sbc.item_code_padre = ANY($1) AND sbc.es_empaque = true
         ORDER BY sbc.item_name_comp`,
        [itemCodesProd]
      );
      // Consolidar por material y calcular cantidad total
      const mapa = {};
      for (const mat of matR.rows) {
        const prod = productos.find(p => p.sap_item_code === mat.item_code_padre);
        const unidades = parseInt(
          String(prod?.unidades_ajustadas || prod?.unidades_programadas || 0)
        );
        if (!mapa[mat.item_code]) {
          mapa[mat.item_code] = {
            item_code:        mat.item_code,
            nombre:           mat.nombre,
            uom:              mat.uom,
            cantidad_total:   0,
            precio_unitario:  parseFloat(mat.precio_unitario),
            stock_disponible: parseFloat(mat.stock_disponible),
          };
        }
        mapa[mat.item_code].cantidad_total +=
          parseFloat(mat.cantidad_por_unidad) * unidades;
      }
      materiales_alistamiento = Object.values(mapa);

      // BOM desglosado por producto_masa_id para cálculo de consumo real en frontend
      for (const mat of matR.rows) {
        const prod = productos.find(p => p.sap_item_code === mat.item_code_padre);
        if (!prod) continue;
        if (!mapa[mat.item_code]) continue;
        if (!mapa[mat.item_code].por_producto) mapa[mat.item_code].por_producto = {};
        mapa[mat.item_code].por_producto[prod.id] = parseFloat(mat.cantidad_por_unidad);
      }
      materiales_alistamiento = Object.values(mapa);
    }

    res.json({ success: true, data: {
      masa: masaInfo,
      productos,
      registro_empaque: registroR.rows[0] || null,
      unidades_terminadas_total,
      materiales_alistamiento,
    }});
  } catch (error) {
    logger.error('Error getEmpaqueInfo:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── POST /api/empaque/:masaId/iniciar ────────────────────────────────────────
exports.iniciarEmpaque = async (req, res) => {
  const client = await db.getClient();
  try {
    const { masaId } = req.params;
    const { fecha_vencimiento, observaciones } = req.body;

    if (!fecha_vencimiento)
      return res.status(400).json({ success: false, message: 'Fecha de vencimiento requerida' });

    await client.query('BEGIN');

    // Verificar HORNEADO completado
    const faseR = await client.query(
      `SELECT estado FROM progreso_fases WHERE masa_id = $1 AND fase = 'HORNEADO'`, [masaId]
    );
    if (!faseR.rows.length || faseR.rows[0].estado !== 'COMPLETADA') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Debe completar HORNEADO antes de iniciar EMPAQUE' });
    }

    // No duplicar
    const existeR = await client.query(
      `SELECT id FROM registros_empaque WHERE masa_id = $1`, [masaId]
    );
    if (existeR.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Ya existe un registro de empaque' });
    }

    const empR = await client.query(
      `INSERT INTO registros_empaque (masa_id, fecha_vencimiento, estado, usuario_id, usuario_nombre, observaciones)
       VALUES ($1, $2, 'EN_PROGRESO', $3, $4, $5) RETURNING *`,
      [masaId, fecha_vencimiento, req.user.id, req.user.nombre_completo, observaciones || null]
    );
    const empaqueId = empR.rows[0].id;

    // Crear detalles por producto — uno por OV para trazabilidad
    // Si no hay OVs en productos_por_masa_ov (masas antiguas), crear uno genérico por producto
    const prodsR = await client.query(
      `SELECT id FROM productos_por_masa WHERE masa_id = $1`, [masaId]
    );
    for (const p of prodsR.rows) {
      // Verificar si hay OVs registradas para este producto
      const ovsR = await client.query(
        `SELECT id FROM productos_por_masa_ov WHERE producto_masa_id = $1`,
        [p.id]
      );
      if (ovsR.rows.length > 0) {
        // Crear un detalle de empaque por OV — el operario empaca OV por OV
        for (const ov of ovsR.rows) {
          await client.query(
            `INSERT INTO empaque_detalles (empaque_id, producto_masa_id, sub_masa_id, unidades_empacadas, unidades_merma, ppm_ov_id)
             VALUES ($1, $2, $3, 0, 0, $4) ON CONFLICT DO NOTHING`,
            [empaqueId, p.id, masaId, ov.id]
          );
        }
      } else {
        // Masa sin OVs registradas (anterior al nuevo modelo) — detalle genérico
        await client.query(
          `INSERT INTO empaque_detalles (empaque_id, producto_masa_id, sub_masa_id, unidades_empacadas, unidades_merma)
           VALUES ($1, $2, $3, 0, 0) ON CONFLICT DO NOTHING`,
          [empaqueId, p.id, masaId]
        );
      }
    }

    await client.query(
      `UPDATE progreso_fases SET estado = 'EN_PROGRESO', usuario_responsable = $2,
         fecha_inicio = COALESCE(fecha_inicio, NOW()), updated_at = NOW()
       WHERE masa_id = $1 AND fase = 'EMPAQUE'`,
      [masaId, req.user.id]
    );
    await client.query(
      `UPDATE masas_produccion SET fase_actual = 'EMPAQUE' WHERE id = $1`, [masaId]
    );

    await client.query('COMMIT');
    res.json({ success: true, message: 'Empaque iniciado', data: empR.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error iniciarEmpaque:', error);
    res.status(500).json({ success: false, message: error.message });
  } finally { client.release(); }
};

// ── PATCH /api/empaque/:masaId/detalle/:productoId ───────────────────────────
exports.actualizarDetalle = async (req, res) => {
  try {
    const { masaId, productoId } = req.params;
    const { unidades_empacadas, unidades_merma } = req.body;

    const empR = await db.query(
      `SELECT id FROM registros_empaque WHERE masa_id = $1 AND estado = 'EN_PROGRESO'`, [masaId]
    );
    if (!empR.rows.length)
      return res.status(400).json({ success: false, message: 'No hay empaque en progreso' });

    const r = await db.query(
      `UPDATE empaque_detalles
       SET unidades_empacadas = COALESCE($3, unidades_empacadas),
           unidades_merma     = COALESCE($4, unidades_merma),
           fecha_actualizacion = NOW()
       WHERE empaque_id = $1 AND producto_masa_id = $2
       RETURNING *`,
      [empR.rows[0].id, productoId,
       unidades_empacadas ?? null, unidades_merma ?? null]
    );

    // unidades_empacadas llega en PAQUETES (lo que teclea el operario de empaque).
    // productos_por_masa.unidades_producidas se usa en toda la app (incl. Planificación
    // dinámica) con semántica de PANES — hay que convertir antes de guardar, si no,
    // la ventana de Planificación mostraría un número equivocado tras empacar.
    if (unidades_empacadas !== undefined) {
      const ppmR = await db.query(
        `SELECT unidades_por_paquete FROM productos_por_masa WHERE id = $1`,
        [productoId]
      );
      const panesPorPaquete = parseFloat(ppmR.rows[0]?.unidades_por_paquete) > 0
        ? parseFloat(ppmR.rows[0].unidades_por_paquete)
        : 1;
      const panesEquivalentes = Math.round(unidades_empacadas * panesPorPaquete);
      await db.query(
        `UPDATE productos_por_masa SET unidades_producidas = $1, usuario_id = $3 WHERE id = $2`,
        [panesEquivalentes, productoId, req.user.id]
      );
    }

    res.json({ success: true, data: r.rows[0] });
  } catch (error) {
    logger.error('Error actualizarDetalle:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── POST /api/empaque/:masaId/completar ──────────────────────────────────────
exports.completarEmpaque = async (req, res) => {
  const client = await db.getClient();
  try {
    const { masaId } = req.params;
    const { observaciones, fecha_local, confirmacion_cantidades } = req.body;

    await client.query('BEGIN');

    const empR = await client.query(
      `SELECT id, sap_doc_entry_entrada, sap_doc_num_entrada,
              sap_doc_entry_salida, sap_doc_num_salida
       FROM registros_empaque WHERE masa_id = $1 AND estado = 'EN_PROGRESO'`, [masaId]
    );
    if (!empR.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'No hay empaque en progreso' });
    }
    const empaqueId = empR.rows[0].id;
    const yaEntrada = empR.rows[0].sap_doc_entry_entrada;
    const yaSalida  = empR.rows[0].sap_doc_entry_salida;

    // ── GUARDIA IDEMPOTENCIA ──────────────────────────────────────────────────
    // Si AMBOS documentos SAP ya existen → no hay nada más que hacer
    if (yaEntrada && yaSalida) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        already_sent: true,
        sap_doc_entry_entrada: yaEntrada,
        sap_doc_num_entrada: empR.rows[0].sap_doc_num_entrada,
        sap_doc_entry_salida: yaSalida,
        sap_doc_num_salida: empR.rows[0].sap_doc_num_salida,
        message: `Empaque ya registrado completamente en SAP (Entrada DocNum ${empR.rows[0].sap_doc_num_entrada}, Salida DocNum ${empR.rows[0].sap_doc_num_salida}). No se puede enviar de nuevo.`,
      });
    }

    // 1. Productos y unidades empacadas
    const prodsR = await client.query(
      `SELECT ppm.id, ppm.sap_item_code, ppm.producto_nombre, ppm.gramaje_unitario,
              COALESCE(ppm.unidades_pan_por_paquete, 1) AS unidades_pan_por_paquete,
              COALESCE(ppm.unidades_por_paquete, 1) AS unidades_por_paquete,
              COALESCE(ed.unidades_empacadas, 0) AS uds_empacadas,
              ppm.kilos_programados, ppm.costo_mp_total_prod
       FROM productos_por_masa ppm
       LEFT JOIN empaque_detalles ed ON ed.empaque_id = $2 AND ed.producto_masa_id = ppm.id
       WHERE ppm.masa_id = $1`,
      [masaId, empaqueId]
    );

    // 1b. Lote de producción, fecha de vencimiento y codigo_masa para U_JZ_NumMasa
    const masaDatosR = await client.query(
      `SELECT mp.lote_produccion, mp.codigo_masa,
              re.fecha_vencimiento,
              rh.fecha_vencimiento_sugerida
       FROM masas_produccion mp
       LEFT JOIN registros_empaque re ON re.masa_id = mp.id
       LEFT JOIN registros_horneado rh ON rh.masa_id = mp.id
       WHERE mp.id = $1
       ORDER BY rh.fecha_registro DESC
       LIMIT 1`,
      [masaId]
    );
    const loteProduccion   = masaDatosR.rows[0]?.lote_produccion || `LOTE-${masaId}`;
    const codigoMasa       = masaDatosR.rows[0]?.codigo_masa     || String(masaId);
    const fechaVencimiento = masaDatosR.rows[0]?.fecha_vencimiento
      || masaDatosR.rows[0]?.fecha_vencimiento_sugerida
      || null;

    // 2. Kg producidos reales + total panes individuales
    const totalUdsProducidas = prodsR.rows.reduce((s, p) => s + parseInt(p.uds_empacadas), 0);
    const totalKgProducidos = prodsR.rows.reduce(
      (s, p) => s + (parseInt(p.uds_empacadas) * parseFloat(p.gramaje_unitario) / 1000), 0
    );
    // Total panes individuales para calcular costo real por unidad de pan
    const totalPanesProducidos = prodsR.rows.reduce(
      (s, p) => s + (parseInt(p.uds_empacadas) * parseFloat(p.unidades_pan_por_paquete || 1)), 0
    );

    // ── GUARDIA RESTRICTIVA: sin unidades empacadas guardadas, no se completa ──
    // Bug real (masas 1918, 1944, 1971, 1975): la usuaria terminaba la fase sin
    // guardar el detalle de empaque; como nunca se intentaba el envío a SAP, el
    // guard de "sapAdvertencias" (paso 9b, basado en `?.error`) no detectaba nada
    // y la masa quedaba COMPLETADA sin haber transmitido unidades. Se corta acá,
    // antes de calcular costos o tocar SAP.
    if (totalUdsProducidas <= 0) {
      await client.query('ROLLBACK');
      return res.status(422).json({
        success: false,
        message: 'No se puede completar el empaque: no hay unidades empacadas guardadas para ningún producto. Guarda el detalle de unidades empacadas antes de completar la fase.',
      });
    }

    // ── DEFENSA FINAL antes de construir cualquier documento SAP ─────────────────
    // Cualquiera de estas guardas aborta TODO el envío (ni entrada ni salida). Empaque
    // corre sobre masas ya pesadas: no corrige nada automáticamente, solo impide enviar
    // basura a SAP; la corrección la hace el administrador del sistema.
    const prodsEmpacados = prodsR.rows.filter(p => parseInt(p.uds_empacadas) > 0);
    const etiquetaProd = (p) => `${p.producto_nombre || 'sin nombre'} [${p.sap_item_code || 'sin código'}]`;

    // (a) BOM válida — MISMO helper de aptitud, solo reglas de BOM (R3 y R4). "Ninguna
    //     línea" no basta: una BOM con solo empaque tampoco pasa. Aplica aun si la entrada
    //     ya existe, porque la salida de materiales de empaque se arma desde la BOM.
    const aptBOM = await validarAptitudMasa(masaId, client, {
      soloBOM: true, productoIds: prodsEmpacados.map(p => p.id),
    });
    if (!aptBOM.apta) {
      await client.query('ROLLBACK');
      logger.warn(`Empaque masa ${masaId}: envío a SAP abortado — BOM inválida: ${aptBOM.bloqueantes.map(b => `${b.sap_item_code}(${b.motivos.join('+')})`).join(', ')}`);
      return res.status(400).json({
        success: false,
        codigo: 'EMPAQUE_SIN_BOM_VALIDA',
        message: `${MSG_SIN_BOM_VALIDA}: ${aptBOM.bloqueantes.map(b => `${b.producto_nombre} [${b.sap_item_code}]`).join('; ')}`,
        bloqueantes: aptBOM.bloqueantes,
      });
    }

    // (b) Peso: un producto empacado con gramaje_unitario <= 0 produce UnitPrice 0 en SAP.
    if (!yaEntrada) {
      const sinPeso = prodsEmpacados.filter(p => !(parseFloat(p.gramaje_unitario) > 0));
      if (sinPeso.length > 0) {
        await client.query('ROLLBACK');
        logger.warn(`Empaque masa ${masaId}: envío a SAP abortado — gramaje_unitario <= 0: ${sinPeso.map(p => p.sap_item_code).join(', ')}`);
        return res.status(400).json({
          success: false,
          codigo: 'EMPAQUE_SIN_PESO_O_COSTO',
          message: `${MSG_SIN_PESO_COSTO}: ${sinPeso.map(etiquetaProd).join('; ')}`,
          productos: sinPeso.map(p => ({ producto_masa_id: p.id, sap_item_code: p.sap_item_code, producto_nombre: p.producto_nombre })),
        });
      }
    }

    // (c) Control de cantidades: Horneado cuenta PANES, Empaque cuenta PAQUETES →
    //     empacadas_panes = paquetes × unidades_por_paquete (valor SAP). Si superan lo
    //     horneado exige confirmar con el nombre de quien confirma.
    let excesoCantidades = [];
    if (!yaEntrada) {
      const hornR = await client.query(
        `SELECT unidades_terminadas, unidades_terminadas_por_producto
         FROM registros_horneado WHERE masa_id = $1 ORDER BY fecha_registro DESC LIMIT 1`,
        [masaId]
      );
      const horneado = hornR.rows[0] || null;
      const porProd = (horneado && horneado.unidades_terminadas_por_producto && typeof horneado.unidades_terminadas_por_producto === 'object')
        ? horneado.unidades_terminadas_por_producto : {};
      const hayDesglose = prodsEmpacados.some(p => Number.isFinite(parseFloat(porProd[String(p.id)])));
      const armar = (p, horneadasPanes) => {
        const paq = parseInt(p.uds_empacadas);
        const upp = parseFloat(p.unidades_por_paquete) > 0 ? parseFloat(p.unidades_por_paquete) : 1;
        return {
          producto_masa_id: p.id, sap_item_code: p.sap_item_code, producto_nombre: p.producto_nombre,
          horneadas_panes: horneadasPanes, empacadas_paquetes: paq, unidades_por_paquete: upp,
          empacadas_panes: Math.round(paq * upp),
        };
      };
      if (hayDesglose) {
        for (const p of prodsEmpacados) {
          const h = parseFloat(porProd[String(p.id)]);
          if (!Number.isFinite(h)) continue; // Horneado no registró este producto: no hay contra qué comparar
          const fila = armar(p, h);
          if (fila.empacadas_panes > h) excesoCantidades.push(fila);
        }
      } else {
        // Sin desglose por producto: se compara contra el total (clave total_sin_desglose o columna).
        const totalH = parseFloat(porProd.total_sin_desglose ?? horneado?.unidades_terminadas);
        if (Number.isFinite(totalH)) {
          const filas = prodsEmpacados.map(p => armar(p, null));
          const totalPanes = filas.reduce((s, f) => s + f.empacadas_panes, 0);
          if (totalPanes > totalH) {
            excesoCantidades = filas.map(f => ({ ...f, horneadas_panes: totalH, comparacion: 'TOTAL_MASA' }));
          }
        } else {
          logger.warn(`Empaque masa ${masaId}: Horneado no registró cantidades — control de cantidades omitido.`);
        }
      }
    }
    const nombreConfirma = String(confirmacion_cantidades?.nombre_confirma ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80);
    if (excesoCantidades.length > 0 && nombreConfirma.length < 3) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        codigo: 'CANTIDADES_EXCEDEN_HORNEADO',
        message: 'Las unidades empacadas superan las unidades terminadas en Horneado. Verifique y, si son correctas, confirme con el nombre de quien autoriza.',
        data: excesoCantidades,
      });
    }

    // 3. Costo MO total (esta masa + sub-masas)
    const masaInfoR = await client.query(
      `SELECT id FROM masas_produccion WHERE id = $1 OR masa_padre_id = $1`, [masaId]
    );
    const masaIds = masaInfoR.rows.map(r => r.id);
    const moR = await client.query(
      `SELECT COALESCE(SUM(costo_calculado),0) AS total
       FROM registros_mano_obra WHERE masa_id = ANY($1)`,
      [masaIds]
    );
    const costoMOTotal = parseFloat(moR.rows[0].total);

    // 4. Costo MP total
    const mpR = await client.query(
      `SELECT COALESCE(SUM(costo_mp_total_prod),0) AS total
       FROM productos_por_masa WHERE masa_id = ANY($1)`,
      [masaIds]
    );
    const costoMPTotal = parseFloat(mpR.rows[0].total);

    // 5. Costo empaque: BOM × precio SAP × unidades empacadas — calculado POR PRODUCTO
    // Construye también el mapa de materiales por producto para SAP (paso 10)
    let costoEmpaqueTotal = 0;
    // materialesPorProducto: { producto_masa_id → [{ item_code, nombre, cantidad, uom, precio }] }
    const materialesPorProducto = {};
    for (const prod of prodsR.rows) {
      if (!prod.sap_item_code || !parseInt(prod.uds_empacadas)) continue;
      const matsR = await client.query(
        `SELECT sbc.item_code_comp, sbc.item_name_comp, sbc.cantidad, sbc.uom,
                COALESCE(sim.costo_unitario, 0) AS precio
         FROM sap_bom_componentes sbc
         LEFT JOIN sap_inventario_mp sim ON sim.item_code = sbc.item_code_comp
         WHERE sbc.item_code_padre = $1 AND sbc.es_empaque = true`,
        [prod.sap_item_code]
      );
      let costoEmpaqueProd = 0;
      materialesPorProducto[prod.id] = [];
      for (const mat of matsR.rows) {
        const cantTotal = parseFloat(mat.cantidad) * parseInt(prod.uds_empacadas);
        const costoMat  = cantTotal * parseFloat(mat.precio);
        costoEmpaqueProd += costoMat;
        materialesPorProducto[prod.id].push({
          item_code:   mat.item_code_comp,
          nombre:      mat.item_name_comp,
          cantidad:    cantTotal,
          uom:         mat.uom,
          precio:      parseFloat(mat.precio),
          costo_total: costoMat,
        });
      }
      prod._costo_empaque = costoEmpaqueProd;
      costoEmpaqueTotal += costoEmpaqueProd;
    }

    // 6. Costo indirecto
    const costoIndPorKg = await getCfg('costo_indirecto_por_kg');
    const costoDepPorKg = await getCfg('costo_depreciacion_por_kg');
    const costoIndirectoTotal = (costoIndPorKg + costoDepPorKg) * totalKgProducidos;

    // 7. Totales masa
    const costoTotalFinal = costoMPTotal + costoMOTotal + costoEmpaqueTotal + costoIndirectoTotal;
    const costoUnitarioFinal = totalUdsProducidas > 0
      ? costoTotalFinal / totalUdsProducidas : 0;
    const costoPanUnitario = totalPanesProducidos > 0
      ? costoTotalFinal / totalPanesProducidos : 0;

    // 8. Actualizar costos finales — MP/MO/indirecto prorrateados por peso REAL
    // producido (uds_empacadas × gramaje_unitario, g por paquete),
    // empaque REAL por producto (BOM). Mismo cálculo que alimenta el UnitPrice
    // de SAP en el paso 10 (ver calcularCostosPorProducto).
    const costosPorProducto = calcularCostosPorProducto(
      prodsR.rows, costoMPTotal, costoMOTotal, costoIndirectoTotal
    );
    for (const prod of prodsR.rows) {
      const { mpProd, moProd, indirectoProd, empaqueProd, totalProd, unitarioProd, panUnitProd } =
        costosPorProducto.get(prod.id);

      await client.query(
        `UPDATE productos_por_masa SET
           costo_mo_total        = $1,
           costo_empaque_total   = $2,
           costo_empaque_real    = $2,
           costo_indirecto_total = $3,
           costo_total_final     = $4,
           costo_unitario_final  = $5,
           costo_pan_unitario    = $6
         WHERE id = $7`,
        [moProd, empaqueProd, indirectoProd,
         totalProd, unitarioProd, panUnitProd, prod.id]
      );
      // costo_mp_total_prod recalculado (antes se dejaba el valor "programado"
      // guardado por pesaje/division; ahora refleja el reparto por peso real)
      await client.query(
        `UPDATE productos_por_masa SET costo_mp_total_prod = $1 WHERE id = $2`,
        [mpProd, prod.id]
      );
    }

    // (d) Defensa final de precio: ninguna línea de InventoryGenEntries puede salir con
    //     UnitPrice <= 0 (tras el redondeo a 2 decimales que se envía a SAP). Si alguna
    //     lo hace, se aborta TODO (el ROLLBACK revierte también los costos del paso 8).
    if (!yaEntrada) {
      const sinPrecio = prodsEmpacados.filter(p => {
        const c = costosPorProducto.get(p.id);
        return !(c && parseFloat(c.unitarioProd.toFixed(2)) > 0);
      });
      if (sinPrecio.length > 0) {
        await client.query('ROLLBACK');
        logger.warn(`Empaque masa ${masaId}: envío a SAP abortado — UnitPrice <= 0: ${sinPrecio.map(p => p.sap_item_code).join(', ')}`);
        return res.status(400).json({
          success: false,
          codigo: 'EMPAQUE_SIN_PESO_O_COSTO',
          message: `${MSG_SIN_PESO_COSTO}: ${sinPrecio.map(etiquetaProd).join('; ')}`,
          productos: sinPrecio.map(p => ({ producto_masa_id: p.id, sap_item_code: p.sap_item_code, producto_nombre: p.producto_nombre })),
        });
      }
    }

    // Confirmación de cantidades: se persiste antes de enviar a SAP (progreso_fases.datos_fase
    // de EMPAQUE, jsonb existente) y su nota viaja en el Comments del documento.
    let notaConfirmacion = '';
    if (excesoCantidades.length > 0) {
      const tsBogota = new Date().toLocaleString('sv-SE', { timeZone: 'America/Bogota' });
      const confirmacion = {
        confirmacion_cantidades: {
          usuario_id: req.user?.id ?? null,
          nombre_confirma: nombreConfirma,
          timestamp_bogota: tsBogota,
          zona_horaria: 'America/Bogota',
          productos: excesoCantidades.map(e => ({
            producto_masa_id: e.producto_masa_id, sap_item_code: e.sap_item_code,
            horneadas_panes: e.horneadas_panes, empacadas_paquetes: e.empacadas_paquetes,
            unidades_por_paquete: e.unidades_por_paquete, empacadas_panes: e.empacadas_panes,
          })),
        },
      };
      await client.query(
        `UPDATE progreso_fases
         SET datos_fase = COALESCE(datos_fase, '{}'::jsonb) || $2::jsonb
         WHERE masa_id = $1 AND fase = 'EMPAQUE'`,
        [masaId, JSON.stringify(confirmacion)]
      );
      notaConfirmacion = ` | Cant. confirmada por ${nombreConfirma} (${tsBogota})`;
      logger.info(`Empaque masa ${masaId}: cantidades sobre lo horneado confirmadas por "${nombreConfirma}" (usuario ${req.user?.id}): ${excesoCantidades.map(e => `${e.sap_item_code} ${e.empacadas_panes}>${e.horneadas_panes}`).join(', ')}`);
    }

    // 9. Marcar empaque y fase completados — SE EJECUTA DESPUÉS de SAP (ver paso 9b más abajo)
    // No se marca COMPLETADA aquí para evitar estado inconsistente si SAP falla

    // 10. Entrada de mercancía SAP (InventoryGenEntries) — PRIMERO. Si esto falla,
    // no se toca la salida de materiales, evitando descuentos duplicados en ALEMP.
    let sapEntradaResult = null;
    if (yaEntrada) {
      sapEntradaResult = { doc_entry: yaEntrada, lineas: null, ya_existia: true };
    } else {
      try {
        const sapServiceEntrada = require('../services/sap.service');
        await sapServiceEntrada.ensureSession();

        const entradaLines = [];
        for (const prod of prodsR.rows) {
          if (!prod.sap_item_code || !prod.uds_empacadas || parseInt(prod.uds_empacadas) <= 0) continue;
          // Mismo costo unitario ya calculado en el paso 8 (calcularCostosPorProducto) —
          // antes se recalculaba aquí por separado con la misma fórmula, con riesgo de
          // desincronizarse del valor persistido en productos_por_masa.
          const { unitarioProd: costoUnitarioProd } = costosPorProducto.get(prod.id);
          const udsEnt = parseInt(prod.uds_empacadas);

          const linea = {
            ItemCode:      prod.sap_item_code,
            Quantity:      udsEnt,
            UnitPrice:     parseFloat(costoUnitarioProd.toFixed(2)),
            WarehouseCode: 'PROTERMI',
            AccountCode:   '14100501',
            BatchNumbers: [{
              BatchNumber:       loteProduccion,
              Quantity:          udsEnt,
              ExpiryDate:        fechaVencimiento
                ? new Date(fechaVencimiento).toISOString().split('T')[0]
                : null,
              ManufacturingDate: fecha_local || new Date().toISOString().split('T')[0],
            }],
            // Bodega PROTERMI exige ubicación en toda transacción (entrada Y salida)
            DocumentLinesBinAllocations: [{
              BinAbsEntry: 1,
              Quantity: udsEnt,
              SerialAndBatchNumbersBaseLine: 0,
            }],
          };
          entradaLines.push(linea);
        }

        if (entradaLines.length) {
          const sapRespEntrada = await sapServiceEntrada.client.post('/InventoryGenEntries', {
            DocDate:       fecha_local || new Date().toISOString().split('T')[0],
            Comments:      `Producción terminada masa ${masaId} - Lote ${loteProduccion}${notaConfirmacion}`.slice(0, LIMITE_COMMENTS_SAP),
            U_JZ_NumMasa:  String(masaId),
            DocumentLines: entradaLines,
          });
          sapEntradaResult = { doc_entry: sapRespEntrada.data.DocEntry, lineas: entradaLines.length };
          logger.info(`InventoryGenEntries masa ${masaId}: DocEntry ${sapRespEntrada.data.DocEntry}`);
          await client.query(
            `UPDATE registros_empaque
               SET sap_doc_entry_entrada = $1, sap_doc_num_entrada = $2, sap_error_entrada = NULL
             WHERE masa_id = $3`,
            [sapRespEntrada.data.DocEntry, String(sapRespEntrada.data.DocNum || ''), masaId]
          );

          await client.query(`
            UPDATE costos_masa SET
              costo_mo_total      = $2,
              costo_cif_total     = $3,
              costo_total_masa    = $4,
              costo_por_kilo      = $5,
              fecha_calculo_final = NOW(),
              updated_at          = NOW()
            WHERE masa_id = $1
          `, [
            masaId,
            costoMOTotal,
            costoIndirectoTotal,
            costoTotalFinal,
            totalKgProducidos > 0 ? costoTotalFinal / totalKgProducidos : 0,
          ]);
        }
      } catch (sapErr) {
        const sapErrDetail = sapErr.response?.data?.error?.message?.value
          || sapErr.response?.data?.error?.message
          || sapErr.message;
        logger.error(`Error InventoryGenEntries masa ${masaId}: ${sapErrDetail}`);
        await client.query(
          `UPDATE registros_empaque SET sap_error_entrada = $1 WHERE masa_id = $2`,
          [sapErrDetail, masaId]
        );
        await client.query('COMMIT');
        return res.status(502).json({
          success: false,
          sap_entrada_error: sapErrDetail,
          message: `No se pudo registrar la entrada de producto terminado en SAP. La salida de materiales de empaque NO fue creada — sin descuento duplicado. Corrige el problema en SAP e intenta de nuevo. Detalle: ${sapErrDetail}`,
        });
      }
    }

    // 11. Salida de materiales de empaque SAP (InventoryGenExits) — SOLO si la entrada
    // fue exitosa (ahora o en un intento anterior). UNA LÍNEA POR PRODUCTO.
    let sapResult = null;
    if (yaSalida) {
      sapResult = { doc_entry: yaSalida, lineas: null, ya_existia: true };
    } else {
      const docLines = [];
      try {
        const sapService = require('../services/sap.service');
        await sapService.ensureSession();

        for (const prod of prodsR.rows) {
          if (!prod.sap_item_code || !parseInt(prod.uds_empacadas)) continue;
          const mats = materialesPorProducto[prod.id] || [];
          for (const mat of mats) {
            if (mat.cantidad <= 0) continue;
            docLines.push({
              ItemCode:      mat.item_code,
              Quantity:      mat.cantidad,
              WarehouseCode: 'ALEMP',
              AccountCode:   '14100501',
            });
          }
        }

        if (docLines.length) {
          const sapResp = await sapService.client.post('/InventoryGenExits', {
            DocDate:       fecha_local || new Date().toISOString().split('T')[0],
            Comments:      `Consumo empaque masa ${masaId}`,
            U_JZ_NumMasa:  String(masaId),
            DocumentLines: docLines,
          });
          sapResult = { doc_entry: sapResp.data.DocEntry, lineas: docLines.length };
          logger.info(`GoodsIssues empaque masa ${masaId}: DocEntry ${sapResp.data.DocEntry} (${docLines.length} líneas)`);
          await client.query(
            `UPDATE registros_empaque
               SET sap_doc_entry_salida = $1, sap_doc_num_salida = $2, sap_error_salida = NULL
             WHERE masa_id = $3`,
            [sapResp.data.DocEntry, String(sapResp.data.DocNum || ''), masaId]
          );

          let lineaIdx = 0;
          for (const prod of prodsR.rows) {
            if (!prod.sap_item_code || !parseInt(prod.uds_empacadas)) continue;
            const mats = materialesPorProducto[prod.id] || [];
            for (const mat of mats) {
              if (mat.cantidad <= 0) continue;
              await client.query(
                `INSERT INTO empaque_consumo_materiales
                   (masa_id, producto_masa_id, item_code_comp, item_name_comp,
                    cantidad_consumida, uom, costo_unitario_mat, costo_total_mat,
                    sap_doc_entry_salida, sap_doc_num_salida)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                 ON CONFLICT DO NOTHING`,
                [masaId, prod.id, mat.item_code, mat.nombre,
                 mat.cantidad, mat.uom, mat.precio, mat.costo_total,
                 sapResp.data.DocEntry, String(sapResp.data.DocNum || '')]
              );
              lineaIdx++;
            }
          }
        }
      } catch (sapErr) {
        const sapErrDetail = sapErr.response?.data?.error?.message?.value
          || sapErr.response?.data?.error?.message
          || sapErr.message;
        logger.warn(`SAP HTTP Error: Bad Request`);
        logger.error(`Error GoodsIssues empaque masa ${masaId}: ${sapErrDetail}`);

        let itemSinStock = null;
        const matchLinea = sapErrDetail?.match(/\[line:\s*(\d+)\]/i);
        if (matchLinea) {
          const lineaIdx = parseInt(matchLinea[1]) - 1;
          if (docLines[lineaIdx]) {
            const itemCode = docLines[lineaIdx].ItemCode;
            const itemR = await db.query(
              `SELECT item_name FROM sap_inventario_mp WHERE item_code = $1`,
              [itemCode]
            );
            const nombre = itemR.rows[0]?.item_name || itemCode;
            itemSinStock = { codigo: itemCode, nombre };
          }
        }

        const mensajeUsuario = itemSinStock
          ? `La entrada de producto terminado YA fue registrada en SAP. No hay suficiente stock de "${itemSinStock.nombre}" (${itemSinStock.codigo}) en SAP — almacén ALEMP. Informa a compras para que verifiquen el saldo antes de reintentar la salida.`
          : `La entrada de producto terminado YA fue registrada en SAP. No se pudo registrar la salida de materiales de empaque. Verifica los saldos en ALEMP e intenta de nuevo.`;

        await client.query(
          `UPDATE registros_empaque SET sap_error_salida = $1 WHERE masa_id = $2`,
          [sapErrDetail, masaId]
        );
        await client.query('COMMIT');
        return res.status(502).json({
          success: false,
          sap_salida_error: sapErrDetail,
          item_sin_stock: itemSinStock,
          message: mensajeUsuario,
        });
      }
    }


    // 9b. Marcar COMPLETADA solo si ambos SAP respondieron OK
    const sapAdvertencias = [];
    if (sapEntradaResult?.error) {
      sapAdvertencias.push(`Entrada de mercancía SAP falló: ${sapEntradaResult.error}`);
    }
    if (sapResult?.error) {
      sapAdvertencias.push(`Salida de materiales de empaque SAP falló: ${sapResult.error}`);
    }

    // ── GUARDIA RESTRICTIVA: exigir DocEntry real de SAP ────────────────────
    // El check de arriba (`?.error`) nunca se activaba porque un envío que
    // nunca se INTENTÓ (entradaLines/docLines vacíos, p.ej. producto sin
    // sap_item_code pese a tener unidades_empacadas > 0) deja sapEntradaResult
    // / sapResult en null, sin `.error`. Complementa (no reemplaza) el guard
    // anterior: exige DocEntry real tanto para la entrada de producto
    // terminado como para la salida de materiales de empaque.
    const sinDocEntry = [];
    if (!sapEntradaResult?.doc_entry) sinDocEntry.push('entrada de producto terminado');
    if (!sapResult?.doc_entry) sinDocEntry.push('salida de materiales de empaque');
    if (sinDocEntry.length > 0) {
      await client.query('COMMIT');
      return res.status(422).json({
        success: false,
        message: `No se puede completar el empaque: no se obtuvo un DocEntry real de SAP para: ${sinDocEntry.join(' y ')}. Verifica que los productos tengan código SAP asociado y vuelve a intentar. La fase permanece EN_PROGRESO.`,
      });
    }

    if (sapAdvertencias.length === 0) {
      // SAP OK → marcar empaque y fase completados
      await client.query(
        `UPDATE registros_empaque SET estado = 'COMPLETADO', fecha_completado = NOW(),
           observaciones = COALESCE($2, observaciones)
         WHERE id = $1`,
        [empaqueId, observaciones || null]
      );
      await client.query(
        `UPDATE progreso_fases SET estado = 'COMPLETADA', porcentaje_completado = 100,
           fecha_completado = NOW(), usuario_responsable = $2,
           updated_at = NOW()
         WHERE masa_id = $1 AND fase = 'EMPAQUE'`,
        [masaId, req.user.id]
      );
      await client.query(
        `UPDATE masas_produccion SET estado = 'COMPLETADA', fase_actual = 'EMPAQUE'
         WHERE id = $1`,
        [masaId]
      );
    }
    // Si SAP falló: la fase queda EN_PROGRESO, el usuario debe reintentar tras corregir SAP

    await client.query('COMMIT');

    const docsFinales = await db.query(
      `SELECT sap_doc_num_entrada, sap_doc_num_salida FROM registros_empaque WHERE id = $1`,
      [empaqueId]
    );

    res.json({
      success: true,
      sap_advertencias: sapAdvertencias,
      sap_doc_num_entrada: docsFinales.rows[0]?.sap_doc_num_entrada || null,
      sap_doc_num_salida: docsFinales.rows[0]?.sap_doc_num_salida || null,
      message: sapAdvertencias.length > 0
        ? `Empaque completado con advertencias SAP. Revisar: ${sapAdvertencias.join(' | ')}`
        : 'Empaque completado. Producción finalizada.',
      data: {
        costos: {
          mp: costoMPTotal,
          mo: costoMOTotal,
          empaque: costoEmpaqueTotal,
          indirecto: costoIndirectoTotal,
          total: costoTotalFinal,
          unitario: costoUnitarioFinal,
        },
        sap_salida: sapResult,
        sap_entrada: sapEntradaResult,
      },
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error completarEmpaque:', error);
    res.status(500).json({ success: false, message: error.message });
  } finally { client.release(); }
};

// ── GET /api/empaque/pendientes ──────────────────────────────────────────────
// Lista todas las masas con HORNEADO completado y EMPAQUE no completado.
// Para sub-masas, hereda sap_doc_num/sap_doc_entry del producto equivalente
// en la masa padre (mismo sap_item_code).
exports.getMasasPendientesEmpaque = async (req, res) => {
  try {
    const fecha = req.query.fecha || new Date().toISOString().slice(0, 10);
    const masasR = await db.query(`
      SELECT mp.id, mp.codigo_masa, mp.nombre_masa, mp.tipo_masa,
             mp.total_kilos_con_merma, mp.fecha_produccion,
             COALESCE((
               SELECT SUM(im.peso_real)
               FROM ingredientes_masa im
               WHERE im.masa_id = mp.id
                 AND im.es_empaque = false
                 AND im.es_decoracion = false
                 AND im.pesado = true
             ), 0) / 1000 AS total_kilos_pesado_real,
             mp.es_subdivision, mp.masa_padre_id,
             mp.lote_produccion,
             mp.es_repeticion, mp.es_adicional,
             pf_e.estado AS estado_empaque,
             COALESCE(pf_h.estado, 'BLOQUEADA') AS estado_horneado
      FROM masas_produccion mp
      JOIN progreso_fases pf_e ON pf_e.masa_id = mp.id AND pf_e.fase = 'EMPAQUE'
      LEFT JOIN progreso_fases pf_h ON pf_h.masa_id = mp.id AND pf_h.fase = 'HORNEADO'
      WHERE (
        pf_e.estado IN ('PENDIENTE', 'EN_PROGRESO')
        OR (
          pf_e.estado = 'COMPLETADA'
          AND EXISTS (
            SELECT 1 FROM registros_empaque re
            WHERE re.masa_id = mp.id
              AND (re.sap_error_entrada IS NOT NULL OR re.sap_error_salida IS NOT NULL)
          )
        )
      )
        AND mp.estado NOT IN ('SUBDIVIDIDA', 'CANCELADA', 'PLANIFICACION')
        AND mp.fecha_produccion = $1
      ORDER BY mp.id DESC
    `, [fecha]);

    if (!masasR.rows.length)
      return res.json({ success: true, data: [] });

    const resultado = [];

    for (const masa of masasR.rows) {
      const prodsR = await db.query(`
        SELECT ppm.id, ppm.sap_item_code, ppm.producto_nombre, ppm.presentacion,
               ppm.gramaje_unitario,
               ppm.unidades_pedidas,
               ppm.unidades_programadas,
               CASE
                 WHEN ppm.division_completada = true AND COALESCE(ppm.cantidad_divisiones, 0) > 0
                 THEN ppm.cantidad_divisiones
                 ELSE GREATEST(COALESCE(ppm.unidades_ajustadas, 0), COALESCE(ppm.unidades_programadas, 0))
               END AS unidades_referencia,
               COALESCE(ppm.division_completada, false) AS division_completada,
               COALESCE(ppm.unidades_producidas, 0) AS unidades_producidas,
               ppm.sap_doc_num, ppm.sap_doc_entry,
               ppm.unidades_por_paquete,
               COALESCE(ppm.multiplo_divisor, 0)   AS multiplo_divisor,
               COALESCE(ppm.unidades_ajustadas, 0) AS unidades_ajustadas,
               COALESCE(ppm.unidades_excedente, 0) AS unidades_excedente
        FROM productos_por_masa ppm
        WHERE ppm.masa_id = $1
        ORDER BY ppm.sap_doc_num, ppm.producto_nombre
      `, [masa.id]);

      let productos = prodsR.rows;

      // Para sub-masas: heredar sap_doc_num del padre por sap_item_code
      if (masa.es_subdivision && masa.masa_padre_id) {
        const padreProdsR = await db.query(`
          SELECT sap_item_code, sap_doc_num, sap_doc_entry
          FROM productos_por_masa
          WHERE masa_id = $1
        `, [masa.masa_padre_id]);

        const mapaDoc = {};
        for (const pp of padreProdsR.rows) {
          if (pp.sap_item_code) mapaDoc[pp.sap_item_code] = {
            sap_doc_num: pp.sap_doc_num,
            sap_doc_entry: pp.sap_doc_entry,
          };
        }

        productos = productos.map(p => ({
          ...p,
          sap_doc_num:   p.sap_doc_num   || mapaDoc[p.sap_item_code]?.sap_doc_num   || null,
          sap_doc_entry: p.sap_doc_entry || mapaDoc[p.sap_item_code]?.sap_doc_entry || null,
        }));
      }

      // Agrupar productos por OV
      const porOV = {};
      for (const p of productos) {
        const ov = p.sap_doc_num || 'SIN_OV';
        if (!porOV[ov]) porOV[ov] = [];
        porOV[ov].push(p);
      }

      const empR = await db.query(`
        SELECT id, estado, fecha_vencimiento,
               sap_error_entrada, sap_error_salida,
               sap_doc_entry_entrada, sap_doc_entry_salida
        FROM registros_empaque WHERE masa_id = $1 LIMIT 1
      `, [masa.id]);

      // Materiales de empaque del BOM para alistamiento anticipado
      const itemCodes = [...new Set(productos.map(p => p.sap_item_code).filter(Boolean))];
      let materialesAlistamiento = [];
      if (itemCodes.length) {
        const matR = await db.query(
          `SELECT sbc.item_code_padre, sbc.item_code_comp, sbc.item_name_comp,
                  sbc.cantidad AS cantidad_por_unidad, sbc.uom,
                  COALESCE(sim.costo_unitario, 0) AS precio_unitario,
                  COALESCE(sim.stock_almp, 0) AS stock_disponible
           FROM sap_bom_componentes sbc
           LEFT JOIN sap_inventario_mp sim ON sim.item_code = sbc.item_code_comp
           WHERE sbc.item_code_padre = ANY($1) AND sbc.es_empaque = true
           ORDER BY sbc.item_name_comp`,
          [itemCodes]
        );
        const mapaMateriales = {};
        for (const mat of matR.rows) {
          const prod = productos.find(p => p.sap_item_code === mat.item_code_padre);
          // unidades_referencia viene en PANES solo cuando division_completada=true (viene de
          // cantidad_divisiones). Si aún no hay división, unidades_referencia ya es PAQUETES
          // (viene de unidades_ajustadas/unidades_programadas) y NO debe dividirse — dividir
          // en ese caso subestima el material 6x (bug detectado 2026-07-28 en BRIOCHE OV617).
          const refValor = parseFloat(prod?.unidades_referencia || prod?.unidades_programadas || 0);
          const panesPorPaqueteRef = parseFloat(prod?.unidades_por_paquete) > 0
            ? parseFloat(prod.unidades_por_paquete)
            : 1;
          const unidades = prod?.division_completada
            ? refValor / panesPorPaqueteRef
            : refValor;
          const key = mat.item_code_comp;
          if (!mapaMateriales[key]) {
            mapaMateriales[key] = {
              item_code:        mat.item_code_comp,
              nombre:           mat.item_name_comp,
              uom:              mat.uom,
              cantidad_total:   0,
              precio_unitario:  parseFloat(mat.precio_unitario),
              stock_disponible: parseFloat(mat.stock_disponible),
            };
          }
          mapaMateriales[key].cantidad_total += parseFloat(mat.cantidad_por_unidad) * unidades;
        }
        materialesAlistamiento = Object.values(mapaMateriales);
      }

      resultado.push({
        id:                      masa.id,
        codigo_masa:             masa.codigo_masa,
        nombre_masa:             masa.nombre_masa,
        tipo_masa:               masa.tipo_masa,
        total_kilos_con_merma:   parseFloat(masa.total_kilos_con_merma || 0),
        total_kilos_pesado_real: parseFloat(masa.total_kilos_pesado_real || 0),
        fecha_produccion:        masa.fecha_produccion,
        es_subdivision:          masa.es_subdivision,
        estado_empaque:          masa.estado_empaque,
        estado_horneado:         masa.estado_horneado,
        horneado_completo:       masa.estado_horneado === 'COMPLETADA',
        lote_produccion:         masa.lote_produccion || null,
        empaque_iniciado:        empR.rows.length > 0,
        empaque_id:              empR.rows[0]?.id || null,
        fecha_vencimiento:       empR.rows[0]?.fecha_vencimiento || null,
        sap_error_entrada:       empR.rows[0]?.sap_error_entrada || null,
        sap_error_salida:        empR.rows[0]?.sap_error_salida || null,
        sap_doc_entry_entrada:   empR.rows[0]?.sap_doc_entry_entrada || null,
        sap_doc_entry_salida:    empR.rows[0]?.sap_doc_entry_salida || null,
        materiales_alistamiento: materialesAlistamiento,
        ovs: Object.entries(porOV).map(([doc_num, prods]) => ({
          doc_num,
          productos: prods,
        })),
      });
    }

    res.json({ success: true, data: resultado });
  } catch (error) {
    logger.error('Error getMasasPendientesEmpaque:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /api/empaque/:masaId/etiqueta/:productoId ────────────────────────────
// ── GET /api/empaque/resumen-variedad?fecha=YYYY-MM-DD ───────────────────────
// Resumen consolidado de unidades por SKU para bodega / alistamiento de empaque
exports.getResumenVariedad = async (req, res) => {
  try {
    const fecha = req.query.fecha || new Date().toISOString().slice(0, 10);

    // 1. Unidades programadas agrupadas por SKU, de todas las masas con EMPAQUE activo
    const productosR = await db.query(
      `SELECT
         ppm.sap_item_code,
         ppm.producto_nombre,
         ppm.gramaje_unitario,
         ppm.unidades_por_paquete,
         ppm.unidades_pan_por_paquete,
         SUM(COALESCE(ppm.unidades_ajustadas, ppm.unidades_programadas))  AS total_unidades,
         SUM(ppm.cantidad_paquetes)     AS total_paquetes,
         COUNT(DISTINCT mp.id)          AS cant_masas,
         STRING_AGG(DISTINCT mp.tipo_masa, ', ' ORDER BY mp.tipo_masa) AS tipos_masa,
         pf.estado                      AS empaque_estado
       FROM productos_por_masa ppm
       JOIN masas_produccion mp ON mp.id = ppm.masa_id
       JOIN progreso_fases pf  ON pf.masa_id = mp.id AND pf.fase = 'EMPAQUE'
       WHERE mp.fecha_produccion = $1
         AND pf.estado IN ('PENDIENTE', 'EN_PROGRESO')
         AND mp.estado != 'CANCELADA'
         AND COALESCE(ppm.unidades_ajustadas, ppm.unidades_programadas) > 0
       GROUP BY
         ppm.sap_item_code,
         ppm.producto_nombre,
         ppm.gramaje_unitario,
         ppm.unidades_por_paquete,
         ppm.unidades_pan_por_paquete,
         pf.estado
       ORDER BY ppm.producto_nombre`,
      [fecha]
    );

    // 2. Materiales de empaque (BOM grupo 182) para cada SKU encontrado
    const itemCodes = [...new Set(productosR.rows.map(r => r.sap_item_code).filter(Boolean))];
    let materialesMap = {};

    if (itemCodes.length > 0) {
      const matsR = await db.query(
        `SELECT
           sbc.item_code_padre,
           sbc.item_code_comp,
           sbc.item_name_comp,
           sbc.cantidad      AS cantidad_por_unidad,
           sbc.uom
         FROM sap_bom_componentes sbc
         WHERE sbc.item_code_padre = ANY($1)
           AND sbc.es_empaque = true
         ORDER BY sbc.item_code_padre, sbc.visual_order`,
        [itemCodes]
      );
      for (const mat of matsR.rows) {
        if (!materialesMap[mat.item_code_padre]) materialesMap[mat.item_code_padre] = [];
        materialesMap[mat.item_code_padre].push({
          item_code:           mat.item_code_comp,
          nombre:              mat.item_name_comp,
          cantidad_por_unidad: parseFloat(mat.cantidad_por_unidad),
          uom:                 mat.uom,
        });
      }
    }

    // 3. Consolidar: agrupar filas del mismo SKU que tengan distinto estado
    //    (puede haber masas PENDIENTE y EN_PROGRESO del mismo SKU)
    const consolidado = {};
    for (const row of productosR.rows) {
      const key = row.sap_item_code || row.producto_nombre;
      if (!consolidado[key]) {
        consolidado[key] = {
          sap_item_code:            row.sap_item_code,
          producto_nombre:          row.producto_nombre,
          gramaje_unitario:         parseFloat(row.gramaje_unitario || 0),
          unidades_por_paquete:     parseFloat(row.unidades_por_paquete || 1),
          unidades_pan_por_paquete: parseFloat(row.unidades_pan_por_paquete || 1),
          total_unidades:           0,
          total_paquetes:           0,
          cant_masas:               0,
          tipos_masa:               new Set(),
          tiene_pendiente:          false,
          tiene_en_progreso:        false,
          materiales:               materialesMap[row.sap_item_code] || [],
        };
      }
      const item = consolidado[key];
      item.total_unidades  += parseInt(row.total_unidades || 0);
      item.total_paquetes  += parseFloat(row.total_paquetes || 0);
      item.cant_masas      += parseInt(row.cant_masas || 0);
      row.tipos_masa?.split(', ').forEach(t => item.tipos_masa.add(t));
      if (row.empaque_estado === 'PENDIENTE')   item.tiene_pendiente   = true;
      if (row.empaque_estado === 'EN_PROGRESO') item.tiene_en_progreso = true;
    }

    const resultado = Object.values(consolidado).map(item => ({
      ...item,
      tipos_masa: [...item.tipos_masa].join(', '),
      materiales: item.materiales.map(m => ({
        ...m,
        cantidad_total: Math.ceil(m.cantidad_por_unidad * item.total_unidades),
      })),
    })).sort((a, b) => a.producto_nombre.localeCompare(b.producto_nombre));

    return res.json({
      success: true,
      data: {
        fecha,
        total_skus:     resultado.length,
        total_unidades: resultado.reduce((s, r) => s + r.total_unidades, 0),
        total_paquetes: resultado.reduce((s, r) => s + r.total_paquetes, 0),
        productos:      resultado,
      },
    });

  } catch (err) {
    logger.error('getResumenVariedad error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.getEtiqueta = async (req, res) => {
  try {
    const { masaId, productoId } = req.params;

    const prodR = await db.query(
      `SELECT ppm.*, re.fecha_vencimiento, mp.lote_produccion
       FROM productos_por_masa ppm
       LEFT JOIN registros_empaque re ON re.masa_id = ppm.masa_id
       LEFT JOIN masas_produccion mp ON mp.id = ppm.masa_id
       WHERE ppm.id = $1 AND ppm.masa_id = $2`,
      [productoId, masaId]
    );
    if (!prodR.rows.length)
      return res.status(404).json({ success: false, message: 'Producto no encontrado' });

    const prod = prodR.rows[0];

    const etqR = await db.query(
      `SELECT * FROM configuracion_etiqueta WHERE sap_item_code = $1`,
      [prod.sap_item_code]
    );
    const etq = etqR.rows[0] || {};

    res.json({
      success: true,
      data: {
        sap_item_code:    prod.sap_item_code,
        nombre_producto:  etq.nombre_producto || prod.producto_nombre,
        presentacion:     prod.presentacion,
        gramaje_unitario: prod.gramaje_unitario,
        peso_neto_txt:    etq.peso_neto_txt || `${prod.gramaje_unitario}g`,
        ingredientes_txt: etq.ingredientes_txt || '',
        alergenos_txt:    etq.alergenos_txt || '',
        condiciones_txt:  etq.condiciones_txt || 'Mantener en lugar fresco y seco',
        registro_invima:  etq.registro_invima || '',
        fabricante_txt:   etq.fabricante_txt || 'La Artesa SAS – Bogotá, Colombia',
        fecha_vencimiento: prod.fecha_vencimiento,
        lote:                 prod.lote_produccion || prod.sap_doc_num || prod.codigo_masa || '',
        costo_unitario_final: prod.costo_unitario_final,
        costo_pan_unitario:   prod.costo_pan_unitario,
      },
    });
  } catch (error) {
    logger.error('Error getEtiqueta:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};
