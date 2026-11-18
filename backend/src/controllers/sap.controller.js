/**
 * Controlador para integración con SAP Business One
 * Sincronización de órdenes de fabricación y agrupación por masas
 */

const db = require('../database/connection');
const sapService = require('../services/sap.service');
const logger = require('../utils/logger');
const { sanitizeForLog } = require('../utils/sapErrorSanitizer');
const { validarAptitudMasa } = require('../services/aptitud.service');
const { simularAjusteDivisorPorGrupo, recalcularTotalesMasa } = require('./fases.controller');

/**
 * @desc    Sincronizar órdenes desde SAP y crear masas de producción
 * @route   POST /api/sap/sincronizar
 * @access  Private (Admin/Supervisor)
 */
const sincronizarSAP = async (req, res, next) => {
  const client = await db.getClient();

  try {
    const { fecha, forzar } = req.body;
    const fechaProduccion = fecha || new Date().toISOString().split('T')[0];

    logger.info(`Iniciando sincronización SAP para fecha: ${fechaProduccion}`);

    await client.query('BEGIN');

    // 1. Verificar si ya existen masas para esta fecha
    if (!forzar) {
      const existenQuery = `
        SELECT COUNT(*) as count
        FROM masas_produccion
        WHERE DATE(fecha_produccion) = $1
      `;
      const existenResult = await client.query(existenQuery, [fechaProduccion]);

      if (parseInt(existenResult.rows[0].count) > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Ya existen masas para esta fecha. Use forzar=true para sobrescribir.',
          data: {
            masas_existentes: parseInt(existenResult.rows[0].count)
          }
        });
      }
    }

    // 2. Obtener órdenes de fabricación desde SAP
    const ordenesSAP = await sapService.getOrdenesProduccion({
      fecha: fechaProduccion,
      estado: 'boposReleased' // Solo órdenes liberadas (Released)
    });

    if (ordenesSAP.length === 0) {
      await client.query('ROLLBACK');
      return res.json({
        success: true,
        message: 'No se encontraron órdenes de fabricación en SAP para esta fecha',
        data: {
          ordenes_procesadas: 0,
          masas_creadas: 0
        }
      });
    }

    logger.info(`Se encontraron ${ordenesSAP.length} órdenes en SAP`);

    // 3. Obtener factor de absorción actual
    const factorQuery = `
      SELECT valor FROM configuracion_sistema WHERE clave = 'factor_absorcion_harina'
    `;
    const factorResult = await client.query(factorQuery);
    const factorAbsorcion = parseFloat(factorResult.rows[0]?.valor || 60);

    // 4. Agrupar órdenes por tipo de masa
    const masasAgrupadas = {};
    const ordenesNoMapeadas = [];

    for (const orden of ordenesSAP) {
      // Buscar tipo de masa en catálogo
      const tipoMasaQuery = `
        SELECT tipo_masa, nombre_masa, requiere_reposo_pre_division, requiere_formado, requiere_camara_frio
        FROM catalogo_tipos_masa
        WHERE codigo_sap = $1 AND activo = TRUE
      `;
      const tipoMasaResult = await client.query(tipoMasaQuery, [orden.ItemNo]);

      if (tipoMasaResult.rows.length === 0) {
        ordenesNoMapeadas.push({
          docEntry: orden.AbsoluteEntry,
          docNum: orden.DocumentNumber,
          itemCode: orden.ItemNo,
          descripcion: orden.ItemNo
        });
        logger.warn(`Orden ${orden.DocumentNumber} (${orden.ItemNo}) no tiene tipo de masa mapeado`);
        continue;
      }

      const tipoMasa = tipoMasaResult.rows[0].tipo_masa;
      const nombreMasa = tipoMasaResult.rows[0].nombre_masa;

      // Agrupar por tipo de masa
      if (!masasAgrupadas[tipoMasa]) {
        masasAgrupadas[tipoMasa] = {
          tipo_masa: tipoMasa,
          nombre_masa: nombreMasa,
          ordenes: [],
          total_kilos: 0,
          requiere_reposo_pre_division: tipoMasaResult.rows[0].requiere_reposo_pre_division,
          requiere_formado: tipoMasaResult.rows[0].requiere_formado,
          requiere_camara_frio: tipoMasaResult.rows[0].requiere_camara_frio
        };
      }

      masasAgrupadas[tipoMasa].ordenes.push(orden);
      masasAgrupadas[tipoMasa].total_kilos += parseFloat(orden.PlannedQuantity || 0);
    }

    // 5. Crear masas de producción
    const masasCreadas = [];
    let ordenCounter = 1;

    for (const tipoMasa in masasAgrupadas) {
      const grupo = masasAgrupadas[tipoMasa];
      const codigoMasa = `MASA-${fechaProduccion.replace(/-/g, '')}-${String(ordenCounter).padStart(3, '0')}`;

      // Calcular merma (configuración por defecto: 5%)
      const porcentajeMerma = 5.0;
      const totalKilosConMerma = grupo.total_kilos * (1 + porcentajeMerma / 100);

      // Crear masa de producción
      const insertMasaQuery = `
        INSERT INTO masas_produccion (
          codigo_masa,
          tipo_masa,
          nombre_masa,
          fecha_produccion,
          total_kilos_base,
          total_kilos_con_merma,
          porcentaje_merma,
          factor_absorcion_usado,
          estado,
          fase_actual,
          es_subdivision,
          es_adicional
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLANIFICACION', 'PLANIFICACION', false, false)
        RETURNING id, uuid
      `;

      const masaResult = await client.query(insertMasaQuery, [
        codigoMasa,
        grupo.tipo_masa,
        grupo.nombre_masa,
        fechaProduccion,
        grupo.total_kilos,
        totalKilosConMerma,
        porcentajeMerma,
        factorAbsorcion
      ]);

      const masaId = masaResult.rows[0].id;

      // Insertar relación con órdenes SAP
      for (const orden of grupo.ordenes) {
        await client.query(
          `INSERT INTO orden_masa_relacion (masa_id, orden_sap_docentry, orden_sap_docnum)
           VALUES ($1, $2, $3)`,
          [masaId, orden.AbsoluteEntry, orden.DocumentNumber]
        );

        // Insertar productos por masa
        await client.query(
          `INSERT INTO productos_por_masa (
             masa_id, producto_codigo, producto_nombre, presentacion,
             unidades_pedidas, unidades_programadas, kilos_pedidos, kilos_programados
           ) VALUES ($1, $2, $3, $4, $5, $5, $6, $6)`,
          [
            masaId,
            orden.ItemNo,
            orden.ItemNo,
            'Por definir',
            parseFloat(orden.PlannedQuantity || 0),
            parseFloat(orden.PlannedQuantity || 0)
          ]
        );
      }

      // Obtener ingredientes de la primera orden (todas deberían tener la misma receta)
      const primeraOrden = grupo.ordenes[0];
      const ingredientes = await sapService.getListaMateriales(primeraOrden.AbsoluteEntry);

      // Insertar ingredientes escalados al total de la masa
      let ordenVisualizacion = 1;
      for (const ingrediente of ingredientes) {
        // Escalar cantidad al total de la masa
        const cantidadPorOrden = parseFloat(ingrediente.PlannedQuantity || 0);
        const cantidadTotal = (cantidadPorOrden / grupo.ordenes[0].PlannedQuantity) * totalKilosConMerma;

        const esHarina = ingrediente.ItemName?.toLowerCase().includes('harina') || false;
        const esAgua = ingrediente.ItemName?.toLowerCase().includes('agua') || false;
        const esPrefermento = ingrediente.ItemName?.toLowerCase().includes('prefermento') || false;

        await client.query(
          `INSERT INTO ingredientes_masa (
             masa_id, ingrediente_sap_code, ingrediente_nombre, orden_visualizacion,
             es_harina, es_agua, es_prefermento, cantidad_gramos, cantidad_kilos
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            masaId,
            ingrediente.ItemCode,
            ingrediente.ItemName,
            ordenVisualizacion++,
            esHarina,
            esAgua,
            esPrefermento,
            cantidadTotal * 1000, // Convertir a gramos
            cantidadTotal
          ]
        );
      }

      // Crear registros de progreso para todas las fases
      const fases = ['PLANIFICACION', 'PESAJE', 'AMASADO', 'DIVISION', 'FORMADO', 'FERMENTACION', 'HORNEADO', 'EMPAQUE'];
      for (let i = 0; i < fases.length; i++) {
        const fase = fases[i];
        // PLANIFICACION inicia EN_PROGRESO, las demás bloqueadas
        const estado = i === 0 ? 'EN_PROGRESO' : 'BLOQUEADA';

        await client.query(
          `INSERT INTO progreso_fases (masa_id, fase, estado, porcentaje_completado)
           VALUES ($1, $2, $3, 0)`,
          [masaId, fase, estado]
        );
      }

      masasCreadas.push({
        id: masaId,
        uuid: masaResult.rows[0].uuid,
        codigo: codigoMasa,
        tipo_masa: grupo.tipo_masa,
        nombre: grupo.nombre_masa,
        ordenes: grupo.ordenes.length,
        kilos_total: totalKilosConMerma
      });

      ordenCounter++;
    }

    await client.query('COMMIT');

    // Registrar en log de sincronización
    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, request_payload, response_payload)
       VALUES ('ORDENES_PRODUCCION', 'SUCCESS', $1, $2)`,
      [
        JSON.stringify({ fecha: fechaProduccion }),
        JSON.stringify({
          ordenes_procesadas: ordenesSAP.length,
          masas_creadas: masasCreadas.length,
          ordenes_no_mapeadas: ordenesNoMapeadas.length
        })
      ]
    );

    logger.info(`Sincronización completada: ${masasCreadas.length} masas creadas`);

    res.json({
      success: true,
      message: 'Sincronización completada exitosamente',
      data: {
        fecha_produccion: fechaProduccion,
        ordenes_procesadas: ordenesSAP.length,
        masas_creadas: masasCreadas.length,
        ordenes_no_mapeadas: ordenesNoMapeadas.length,
        masas: masasCreadas,
        advertencias: ordenesNoMapeadas.length > 0 ? [
          `${ordenesNoMapeadas.length} órdenes no pudieron ser mapeadas a un tipo de masa`
        ] : [],
        ordenes_sin_mapeo: ordenesNoMapeadas
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error en sincronización SAP:', sanitizeForLog(error));

    // Registrar error en log
    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, error_message)
       VALUES ('ORDENES_PRODUCCION', 'ERROR', $1)`,
      [error.message]
    ).catch(err => logger.error('Error al guardar log:', err));

    res.status(500).json({
      success: false,
      message: 'Error al sincronizar con SAP',
      error: error.message
    });
  } finally {
    client.release();
  }
};

/**
 * @desc    Obtener órdenes de SAP sin sincronizar
 * @route   GET /api/sap/ordenes
 * @access  Private
 */
const getOrdenes = async (req, res, next) => {
  try {
    const { fecha, estado } = req.query;

    const ordenes = await sapService.getOrdenesProduccion({ fecha, estado });

    res.json({
      success: true,
      data: ordenes,
      count: ordenes.length
    });
  } catch (error) {
    logger.error('Error al obtener órdenes de SAP:', sanitizeForLog(error));
    res.status(500).json({
      success: false,
      message: 'Error al consultar SAP',
      error: error.message
    });
  }
};

/**
 * @desc    Verificar disponibilidad de stock para una masa
 * @route   GET /api/sap/stock/:masaId
 * @access  Private
 */
const verificarStock = async (req, res, next) => {
  try {
    const { masaId } = req.params;

    // Obtener ingredientes de la masa
    const ingredientesQuery = `
      SELECT ingrediente_sap_code, ingrediente_nombre, cantidad_kilos
      FROM ingredientes_masa
      WHERE masa_id = $1
      ORDER BY orden_visualizacion
    `;
    const ingredientesResult = await db.query(ingredientesQuery, [masaId]);

    if (ingredientesResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Masa no encontrada o sin ingredientes'
      });
    }

    // Verificar stock de cada ingrediente en SAP
    const stockInfo = [];
    for (const ingrediente of ingredientesResult.rows) {
      try {
        const stock = await sapService.verificarStock(ingrediente.ingrediente_sap_code, 'MP01'); // Bodega MP
        stockInfo.push({
          codigo: ingrediente.ingrediente_sap_code,
          nombre: ingrediente.ingrediente_nombre,
          cantidad_requerida: ingrediente.cantidad_kilos,
          stock: stock,
          suficiente: stock.disponible >= ingrediente.cantidad_kilos
        });
      } catch (error) {
        stockInfo.push({
          codigo: ingrediente.ingrediente_sap_code,
          nombre: ingrediente.ingrediente_nombre,
          cantidad_requerida: ingrediente.cantidad_kilos,
          error: error.message
        });
      }
    }

    const todoDisponible = stockInfo.every(item => item.suficiente === true);

    res.json({
      success: true,
      data: {
        masa_id: masaId,
        todo_disponible: todoDisponible,
        ingredientes: stockInfo
      }
    });
  } catch (error) {
    logger.error('Error al verificar stock:', sanitizeForLog(error));
    res.status(500).json({
      success: false,
      message: 'Error al verificar disponibilidad de stock',
      error: error.message
    });
  }
};

/**
 * @desc    Obtener histórico de sincronizaciones
 * @route   GET /api/sap/historial
 * @access  Private
 */
const getHistorialSync = async (req, res, next) => {
  try {
    const { limit = 50 } = req.query;

    const query = `
      SELECT
        id,
        tipo_operacion,
        estado,
        error_message,
        request_payload,
        response_payload,
        fecha_operacion
      FROM sap_sync_log
      ORDER BY fecha_operacion DESC
      LIMIT $1
    `;

    const result = await db.query(query, [limit]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    logger.error('Error al obtener historial:', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener historial de sincronizaciones',
      error: error.message
    });
  }
};

/**
 * @desc    Sincronización DEMO (sin SAP real) - Para demos y desarrollo
 * @route   POST /api/sap/sincronizar-demo
 * @access  Private (Admin/Supervisor)
 */
const sincronizarDemo = async (req, res, next) => {
  const client = await db.getClient();

  try {
    const { fecha } = req.body;
    const fechaProduccion = fecha || new Date().toISOString().split('T')[0];

    logger.info(`Iniciando sincronización DEMO para fecha: ${fechaProduccion}`);

    await client.query('BEGIN');

    // Datos de órdenes simuladas
    const ordenesSimuladas = [
      {
        AbsoluteEntry: 1001,
        DocumentNumber: '1001',
        ItemNo: 'HAMB-GOLD-6',
        PlannedQuantity: 50,
        ProductionOrderStatus: 'boposReleased'
      },
      {
        AbsoluteEntry: 1002,
        DocumentNumber: '1002',
        ItemNo: 'HAMB-GOLD-12',
        PlannedQuantity: 30,
        ProductionOrderStatus: 'boposReleased'
      },
      {
        AbsoluteEntry: 1003,
        DocumentNumber: '1003',
        ItemNo: 'PAN-ARABE-6',
        PlannedQuantity: 100,
        ProductionOrderStatus: 'boposReleased'
      }
    ];

    logger.info(`Se simularon ${ordenesSimuladas.length} órdenes`);

    // Obtener factor de absorción actual
    const factorQuery = `
      SELECT valor FROM configuracion_sistema WHERE clave = 'factor_absorcion_harina'
    `;
    const factorResult = await client.query(factorQuery);
    const factorAbsorcion = parseFloat(factorResult.rows[0]?.valor || 60);

    // Mapeo simulado de tipos de masa
    const tiposMasaMap = {
      'HAMB-GOLD-6': { tipo: 'GOLD', nombre: 'Hamburguesa Gold' },
      'HAMB-GOLD-12': { tipo: 'GOLD', nombre: 'Hamburguesa Gold' },
      'PAN-ARABE-6': { tipo: 'ARABE', nombre: 'Pan Árabe' }
    };

    // Agrupar órdenes por tipo de masa
    const masasAgrupadas = {};

    for (const orden of ordenesSimuladas) {
      const tipoInfo = tiposMasaMap[orden.ItemNo];
      if (!tipoInfo) continue;

      if (!masasAgrupadas[tipoInfo.tipo]) {
        masasAgrupadas[tipoInfo.tipo] = {
          tipo_masa: tipoInfo.tipo,
          nombre_masa: tipoInfo.nombre,
          ordenes: [],
          total_kilos: 0
        };
      }

      masasAgrupadas[tipoInfo.tipo].ordenes.push(orden);
      masasAgrupadas[tipoInfo.tipo].total_kilos += parseFloat(orden.PlannedQuantity);
    }

    // Crear masas de producción
    const masasCreadas = [];
    let ordenCounter = 1;

    for (const tipoMasa in masasAgrupadas) {
      const grupo = masasAgrupadas[tipoMasa];
      const codigoMasa = `MASA-${fechaProduccion.replace(/-/g, '')}-${tipoMasa}-${ordenCounter}`;

      const porcentajeMerma = 5.0;
      const totalKilosConMerma = grupo.total_kilos * (1 + porcentajeMerma / 100);

      // Crear masa de producción
      const insertMasaQuery = `
        INSERT INTO masas_produccion (
          codigo_masa,
          tipo_masa,
          nombre_masa,
          fecha_produccion,
          total_kilos_base,
          total_kilos_con_merma,
          porcentaje_merma,
          factor_absorcion_usado,
          estado,
          fase_actual,
          created_by,
          es_subdivision,
          es_adicional
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'EN_PROCESO', 'PESAJE', $9, false, false)
        RETURNING id, uuid
      `;

      const masaResult = await client.query(insertMasaQuery, [
        codigoMasa,
        grupo.tipo_masa,
        grupo.nombre_masa,
        fechaProduccion,
        grupo.total_kilos,
        totalKilosConMerma,
        porcentajeMerma,
        factorAbsorcion,
        req.user.id
      ]);

      const masaId = masaResult.rows[0].id;

      // Insertar productos por masa
      for (const orden of grupo.ordenes) {
        await client.query(
          `INSERT INTO productos_por_masa (
             masa_id, producto_codigo, producto_nombre, presentacion, gramaje_unitario,
             unidades_pedidas, unidades_programadas, kilos_pedidos, kilos_programados
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            masaId,
            orden.ItemNo,
            orden.ItemNo,
            'BOLSA_6',
            85, // Gramaje estimado
            parseFloat(orden.PlannedQuantity),
            parseFloat(orden.PlannedQuantity) * 1.05, // Con merma
            parseFloat(orden.PlannedQuantity) * 0.085,
            parseFloat(orden.PlannedQuantity) * 0.085 * 1.05
          ]
        );
      }

      // Insertar ingredientes simulados (básicos)
      const ingredientesBase = [
        { nombre: 'Harina Panadera 000', porcentaje: 100, esHarina: true },
        { nombre: 'Agua', porcentaje: 60, esAgua: true },
        { nombre: 'Sal', porcentaje: 2, esHarina: false },
        { nombre: 'Levadura Fresca', porcentaje: 3, esHarina: false },
        { nombre: 'Azúcar', porcentaje: 8, esHarina: false }
      ];

      let ordenVisualizacion = 1;
      for (const ing of ingredientesBase) {
        const cantidadGramos = (totalKilosConMerma * 1000 * ing.porcentaje) / 100;
        await client.query(
          `INSERT INTO ingredientes_masa (
             masa_id, ingrediente_sap_code, ingrediente_nombre, orden_visualizacion,
             porcentaje_panadero, es_harina, es_agua, cantidad_gramos, cantidad_kilos
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            masaId,
            `MP-${ing.nombre.substring(0,3).toUpperCase()}-001`,
            ing.nombre,
            ordenVisualizacion++,
            ing.porcentaje,
            ing.esHarina || false,
            ing.esAgua || false,
            cantidadGramos,
            cantidadGramos / 1000
          ]
        );
      }

      // Crear registros de progreso
      const fases = ['PESAJE', 'AMASADO', 'DIVISION', 'FORMADO', 'FERMENTACION', 'HORNEADO', 'EMPAQUE'];
      for (let i = 0; i < fases.length; i++) {
        const fase = fases[i];
        const estado = i === 0 ? 'EN_PROGRESO' : 'BLOQUEADA';

        await client.query(
          `INSERT INTO progreso_fases (masa_id, fase, estado, porcentaje_completado, fecha_inicio)
           VALUES ($1, $2, $3, 0, $4)`,
          [masaId, fase, estado, i === 0 ? new Date() : null]
        );
      }

      masasCreadas.push({
        id: masaId,
        uuid: masaResult.rows[0].uuid,
        codigo: codigoMasa,
        tipo_masa: grupo.tipo_masa,
        nombre: grupo.nombre_masa,
        ordenes: grupo.ordenes.length,
        kilos_total: totalKilosConMerma
      });

      ordenCounter++;
    }

    await client.query('COMMIT');

    logger.info(`Sincronización DEMO completada: ${masasCreadas.length} masas creadas`);

    res.json({
      success: true,
      message: 'Sincronización DEMO completada exitosamente (sin conexión SAP real)',
      data: {
        fecha_produccion: fechaProduccion,
        ordenes_procesadas: ordenesSimuladas.length,
        masas_creadas: masasCreadas.length,
        masas: masasCreadas,
        modo: 'DEMO'
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error en sincronización DEMO:', error);

    res.status(500).json({
      success: false,
      message: 'Error al sincronizar en modo DEMO',
      error: error.message
    });
  } finally {
    client.release();
  }
};

/**
 * @desc    Sincronizar desde Órdenes de Venta SAP (OV → Empaque)
 *          Agrupa por U_JZ_Tipos_Masa y calcula Quantity × SalesQtyPerPackUnit
 * @route   POST /api/sap/sincronizar-ov
 * @access  Private (Admin/Supervisor)
 */
const sincronizarDesdeOV = async (req, res, next) => {
  const client = await db.getClient();

  try {
    const { fecha, forzar } = req.body;
    const fechaProduccion = fecha || new Date().toISOString().split('T')[0];

    logger.info(`Iniciando sincronización OV SAP para fecha: ${fechaProduccion}`);

    await client.query('BEGIN');

    // ─────────────────────────────────────────────────────────────────
    // LÓGICA NO-DESTRUCTIVA:
    // - forzar=true + masa en PLANIFICACION  → eliminar y recrear
    // - forzar=true + masa en otra fase      → PRESERVAR (no tocar)
    // - forzar=false                         → error si ya existen masas
    // ─────────────────────────────────────────────────────────────────
    let tiposMasaEnProceso = []; // tipos que ya avanzaron → no recrear
    let masasEliminadas = 0;

    if (forzar) {
      const masasExistentes = await client.query(
        `SELECT id, codigo_masa, tipo_masa, fase_actual, estado, masa_padre_id, fue_subdividida
         FROM masas_produccion
         WHERE DATE(fecha_produccion) = $1`,
        [fechaProduccion]
      );

      for (const masa of masasExistentes.rows) {
        const estaEnPlanificacion = masa.fase_actual === 'PLANIFICACION';
        // Fix B (masa 2067 / sap.controller.js, sesión masas_lotes_simulados):
        // una masa padre recién subdividida (Fix B) queda con
        // estado='SUBDIVIDIDA' (en la lista de abajo) pero fase_actual SIGUE
        // en 'PLANIFICACION' a propósito (no se toca, es un dead-end — sus
        // tandas avanzan solas). Sin este chequeo de fue_subdividida, esa
        // fila calificaba como eliminable acá y el DELETE reventaba con
        // violación de FK (masa_padre_id de sus tandas la referencia, sin
        // ON DELETE CASCADE) en cuanto el día tuviera una masa ya
        // subdividida y alguien corriera una resincronización forzada.
        const estadoEliminable = ['PLANIFICACION', 'CANCELADA', 'SUBDIVIDIDA'].includes(masa.estado)
          && !masa.fue_subdividida;

        // Si es sub-masa, verificar que su padre no esté en producción.
        // Mismo riesgo que estadoEliminable de arriba: un padre subdividido
        // (fue_subdividida=true) tiene fase_actual='PLANIFICACION' a
        // propósito (Fix B) y estado='SUBDIVIDIDA' (en la lista de abajo) —
        // sin este chequeo, padreEnProduccion daría false (padre "no está en
        // producción") para el padre de una tanda, dejando esa tanda
        // desprotegida si por algún motivo histórico/edge-case llegara con
        // fase_actual='PLANIFICACION' también. fue_subdividida=true implica
        // "padre ya produjo sus tandas" sin importar qué diga la lista de
        // estados — se chequea aparte, no se agrega a la lista.
        let padreEnProduccion = false;
        if (masa.masa_padre_id) {
          const padreResult = await client.query(
            `SELECT estado, fase_actual, fue_subdividida FROM masas_produccion WHERE id = $1`,
            [masa.masa_padre_id]
          );
          if (padreResult.rows.length > 0) {
            const padre = padreResult.rows[0];
            padreEnProduccion = padre.fue_subdividida ||
                                padre.fase_actual !== 'PLANIFICACION' ||
                                !['PLANIFICACION', 'CANCELADA', 'SUBDIVIDIDA'].includes(padre.estado);
          }
        }

        if (estaEnPlanificacion && estadoEliminable && !padreEnProduccion) {
          await client.query(
            `DELETE FROM masas_produccion WHERE id = $1`,
            [masa.id]
          );
          masasEliminadas++;
          logger.info(`Masa eliminada (${masa.estado}): ${masa.codigo_masa}`);
        } else {
          tiposMasaEnProceso.push(masa.tipo_masa);
          logger.info(`Masa PRESERVADA (${masa.fase_actual}/${masa.estado}): ${masa.codigo_masa}`);
        }
      }

      if (masasEliminadas > 0)
        logger.info(`${masasEliminadas} masas en PLANIFICACION eliminadas para ${fechaProduccion}`);
      if (tiposMasaEnProceso.length > 0)
        logger.info(`${tiposMasaEnProceso.length} masas preservadas (en producción): [${tiposMasaEnProceso.join(', ')}]`);

    } else {
      // forzar=false: lógica inteligente — no bloquear, sino agregar/crear según estado
      const existenResult = await client.query(
        `SELECT COUNT(*) as count FROM masas_produccion WHERE DATE(fecha_produccion) = $1`,
        [fechaProduccion]
      );
      // Si no existen masas, flujo normal (no hacer nada aquí)
      // Si existen, la lógica por tipo de masa se maneja más abajo en el loop
    }

    // ── ADVISORY LOCK: serializar sincronizaciones concurrentes para la misma fecha ──
    // Convierte la fecha a un entero estable para usar como lock key
    // Previene race conditions cuando el usuario dispara varias veces el botón
    const lockKey = parseInt(fechaProduccion.replace(/-/g, ''), 10);
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [lockKey]);
    logger.info(`Advisory lock adquirido para fecha ${fechaProduccion} (key=${lockKey})`);

    // 2. Obtener datos combinados OV + artículos desde SAP
    const productos = await sapService.getDatosParaSincronizacion(fechaProduccion);

    if (productos.length === 0) {
      await client.query('ROLLBACK');
      return res.json({
        success: true,
        message: 'No se encontraron OV abiertas en SAP para esta fecha',
        data: { productos_procesados: 0, masas_creadas: 0 }
      });
    }

    // 3. Obtener factor de absorción
    const factorResult = await client.query(
      `SELECT valor FROM configuracion_sistema WHERE clave = 'factor_absorcion_harina'`
    );
    const factorAbsorcion = parseFloat(factorResult.rows[0]?.valor || 60);

    // 4. Agrupar productos por tipoMasa + categoría (repetición Series=89 nunca se mezcla con OV normales)
    const masasAgrupadas = {};
    for (const prod of productos) {
      const esRepeticionLinea = prod.series === 89;
      const claveGrupo = `${prod.tipoMasa}__${esRepeticionLinea ? 'REP' : 'NORMAL'}`;
      if (!masasAgrupadas[claveGrupo]) {
        masasAgrupadas[claveGrupo] = {
          tipo_masa: prod.tipoMasa,
          es_repeticion_grupo: esRepeticionLinea,
          productos: [],
        };
      }
      masasAgrupadas[claveGrupo].productos.push(prod);
    }

    // 5. Crear masas de producción
    const masasCreadas = [];
    const masasOmitidas = [];
    // Inicializar ordenCounter desde el máximo ya existente en BD para esta fecha
    // Evita colisiones de codigo_masa al sincronizar varias veces el mismo día
    const maxCorrelativoResult = await client.query(
      `SELECT COALESCE(MAX(
        CAST(
          REGEXP_REPLACE(codigo_masa, '^MASA-OV-\\d{8}-(\\d+).*$', '\\1')
          AS INTEGER
        )
      ), 0) AS max_correlativo
       FROM masas_produccion
       WHERE DATE(fecha_produccion) = $1
         AND codigo_masa ~ '^MASA-OV-\\d{8}-\\d+'
         AND es_subdivision = false`,
      [fechaProduccion]
    );
    let ordenCounter = (maxCorrelativoResult.rows[0]?.max_correlativo || 0) + 1;

    // Acumula docEntry únicos de OV efectivamente sincronizadas en este run
    // (para marcarlas en SAP con U_JZ_TxOP tras el COMMIT)
    const docEntriesSincronizados = new Set();

    for (const claveGrupo in masasAgrupadas) {
      const grupo = masasAgrupadas[claveGrupo];
      const tipoMasa = grupo.tipo_masa;
      const esRepeticionGrupo = grupo.es_repeticion_grupo;

      // ── CONTROL ANTI-DUPLICACIÓN ─────────────────────────────────────
      // Verificar qué pares docEntry+itemCode ya están importados para esta fecha
      // (el control es por línea de OV, no por OV completa, porque una OV puede
      //  tener productos de múltiples tipos de masa)
      const docEntriesGrupo = [...new Set(grupo.productos.map(p => p.docEntry))];
      const yaImportadosResult = await client.query(
        `SELECT sap_doc_entry, sap_item_code
         FROM productos_por_masa_ov
         WHERE masa_id IN (
           SELECT id FROM masas_produccion
           WHERE DATE(fecha_produccion) = $1
             AND estado != 'CANCELADA'
         )
         AND sap_doc_entry = ANY($2::int[])`,
        [fechaProduccion, docEntriesGrupo]
      );
      const yaImportadosSet = new Set(
        yaImportadosResult.rows.map(r => `${r.sap_doc_entry}__${r.sap_item_code}`)
      );
      // Filtrar solo productos cuyo par docEntry+itemCode NO esté importado aún
      const productosNuevos = grupo.productos.filter(
        p => !yaImportadosSet.has(`${p.docEntry}__${p.itemCode}`)
      );
      if (productosNuevos.length === 0) {
        logger.info(`Tipo ${tipoMasa} — todos los productos ya importados, omitiendo`);
        ordenCounter++;
        continue;
      }
      // Trabajar solo con los productos nuevos
      grupo.productos = productosNuevos;
      grupo.productos.forEach(p => docEntriesSincronizados.add(p.docEntry));
      // ─────────────────────────────────────────────────────────────────

      // Calcular kilos por producto desde BOM local (grupo_sap=181, excluyendo empaque)
      // Movido aquí (antes de cualquier branch) para estar disponible tanto en el camino
      // de "masa existente en planificación" como en el de "crear masa nueva" — evita
      // ReferenceError por temporal dead zone cuando solo corre el primer camino.
      const kiloPorItemCode = {};
      const itemCodesGrupoCalc = [...new Set(grupo.productos.map(p => p.itemCode))];
      for (const itemCode of itemCodesGrupoCalc) {
        const bomResult = await client.query(
          `SELECT COALESCE(SUM(cantidad), 0) as kg_por_unidad
           FROM sap_bom_componentes
           WHERE item_code_padre = $1 AND grupo_sap = 181`,
          [itemCode]
        );
        const kgBOM = parseFloat(bomResult.rows[0].kg_por_unidad || 0);
        // El peso SOLO sale de la BOM sincronizada (nunca de sap_articulos.gramaje /
        // SWeight1, ni de estimaciones). Sin BOM los kilos quedan en 0: la OV se importa
        // y se ve en Orbit, pero la masa no se puede aprobar hasta que exista la BOM
        // (services/aptitud.service.js).
        kiloPorItemCode[itemCode] = kgBOM > 0 ? kgBOM : 0;
        if (!(kgBOM > 0)) {
          logger.warn(`sincronizarDesdeOV: ${itemCode} sin BOM con peso (grupo 181) — kilos en 0; la masa quedará bloqueada al aprobar hasta crear/sincronizar la BOM en SAP.`);
        }
      }

      // Dato maestro de producto (unidades_por_paquete, multiplo_divisor, tamanio,
      // forma, peso_masa_dividida, dias_vencimiento) YA RESUELTO por Inventario/
      // Artículos (sap_articulos) — se LEE aquí, no se recalcula. Decisión de negocio
      // (sesión 2026-08-20, 3.8): si un item_code todavía no está sincronizado en
      // sap_articulos, no se bloquea la creación de la masa — se usa el default
      // histórico (1 para unidades_por_paquete, 0 para multiplo_divisor, null para el
      // resto) con warning logueado, igual que el comportamiento previo de
      // resolverUnidadesPorPaquete cuando no había ni SAP ni patrón de nombre.
      const atributosMaestroPorItemCode = {};
      const articulosMaestroResult = await client.query(
        `SELECT item_code, sales_qty_per_pack, multiplo_divisor, tamanio, forma, peso_masa_dividida, dias_vencimiento
         FROM sap_articulos WHERE item_code = ANY($1::varchar[])`,
        [itemCodesGrupoCalc]
      );
      const articulosMaestroMap = Object.fromEntries(articulosMaestroResult.rows.map(r => [r.item_code, r]));
      for (const itemCode of itemCodesGrupoCalc) {
        const art = articulosMaestroMap[itemCode];
        if (!art) {
          logger.warn(`sincronizarDesdeOV: ${itemCode} sin sincronizar en sap_articulos (Inventario/Artículos) — usando defaults (unidades_por_paquete=1, multiplo_divisor=0, sin tamaño/forma/peso/vencimiento)`);
        }
        atributosMaestroPorItemCode[itemCode] = {
          unidadesPorPaquete: art?.sales_qty_per_pack != null && parseFloat(art.sales_qty_per_pack) > 0
            ? parseFloat(art.sales_qty_per_pack) : 1,
          multiploDivisor: art?.multiplo_divisor != null ? parseInt(art.multiplo_divisor) : 0,
          tamanio: art?.tamanio || null,
          forma: art?.forma || null,
          pesoMasaDividida: art?.peso_masa_dividida != null ? parseFloat(art.peso_masa_dividida) : null,
          diasVencimiento: art?.dias_vencimiento != null ? parseInt(art.dias_vencimiento) : null,
        };
      }

      // Verificar si ya existe una masa de este tipo para esta fecha
      const masaExistenteResult = await client.query(
        `SELECT id, codigo_masa, estado, fase_actual
         FROM masas_produccion
         WHERE DATE(fecha_produccion) = $1
           AND tipo_masa = $2
           AND es_repeticion = $3
           AND es_subdivision = false
           AND es_adicional = false
           AND masa_padre_id IS NULL
           AND estado != 'CANCELADA'
         ORDER BY id DESC
         LIMIT 1`,
        [fechaProduccion, tipoMasa, esRepeticionGrupo]
      );

      const masaExistente = masaExistenteResult.rows[0] || null;
      // Estados terminales/muertos: la masa nunca va a llegar a Pesaje por sí
      // misma (ya se subdividió, ya se completó, o se canceló) — sin importar
      // que fase_actual siga en PLANIFICACION (las masas SUBDIVIDIDA nunca
      // avanzan de fase ellas mismas, sus sub-masas sí). Nunca son fusionables.
      const esEstadoTerminal = masaExistente &&
        ['COMPLETADA', 'SUBDIVIDIDA', 'CANCELADA'].includes(masaExistente.estado);
      // Hallazgo 5 (QA 2026-08-26): el criterio de negocio es "Pesaje no ha
      // iniciado" (fase_actual sigue en PLANIFICACION), NO "todavía no se
      // aprobó". Antes de este fix, estado==='APROBADA' por sí solo bastaba
      // para excluir la fusión directa (ver cc9d208, 2026-03-06) aunque Pesaje
      // nunca se hubiera tocado — creando una ADICIONAL separada en vez de
      // sumar el producto a la masa existente y reabrir su aprobación para
      // que se revise con el dato completo.
      const estaEnPlanificacion = masaExistente &&
        masaExistente.fase_actual === 'PLANIFICACION' &&
        !esEstadoTerminal;
      // Si se va a fusionar en una masa que ya estaba aprobada, hay que
      // reabrir su aprobación — alguien tiene que revisarla de nuevo con el
      // producto nuevo ya sumado, no dejarla aprobada "a medias" en silencio.
      const requiereReaperturaAprobacion = estaEnPlanificacion &&
        masaExistente.estado === 'APROBADA';
      // Completada: ya terminó todo el ciclo — se trata como en producción (masa ADICIONAL si llega OV nueva)
      const estaCompletada = masaExistente &&
        masaExistente.estado === 'COMPLETADA';
      // En producción: no fusionable directo y no completada — o bien Pesaje
      // ya inició (fase_actual avanzó), o bien quedó en un estado terminal
      // que impide seguir sumándole aunque fase_actual no haya avanzado.
      const estaEnProduccion = masaExistente && !estaCompletada && !estaEnPlanificacion;

      // FIX 2026-08-04: antes de crear OTRA masa ADICIONAL, buscar si ya existe una
      // ADICIONAL de este mismo tipo que siga sin aprobar (PLANIFICACION) — en ese caso
      // hay que sumarle ahí en vez de crear una nueva. Reproducido en vivo el 3-ago:
      // el query de masaExistente de arriba excluye es_adicional=true, así que cada
      // sync sucesivo creaba una ADICIONAL distinta en vez de consolidarlas mientras
      // ninguna hubiera iniciado pesaje. Respeta es_repeticion=true (esas SIEMPRE
      // deben quedar separadas, nunca entran a este bloque).
      let masaParaMerge = estaEnPlanificacion ? masaExistente : null;
      let mergeRequiereReapertura = requiereReaperturaAprobacion;
      if (!masaParaMerge && (estaEnProduccion || estaCompletada) && !forzar) {
        const adicionalExistenteResult = await client.query(
          `SELECT id, uuid, codigo_masa, estado, fase_actual
           FROM masas_produccion
           WHERE DATE(fecha_produccion) = $1
             AND tipo_masa = $2
             AND es_repeticion = $3
             AND es_subdivision = false
             AND es_adicional = true
             AND fase_actual = 'PLANIFICACION'
             AND estado NOT IN ('COMPLETADA', 'SUBDIVIDIDA', 'CANCELADA')
           ORDER BY id DESC
           LIMIT 1`,
          [fechaProduccion, tipoMasa, esRepeticionGrupo]
        );
        if (adicionalExistenteResult.rows.length > 0) {
          masaParaMerge = adicionalExistenteResult.rows[0];
          mergeRequiereReapertura = masaParaMerge.estado === 'APROBADA';
          logger.info(`Tipo ${tipoMasa} — sumando a ADICIONAL existente sin aprobar (masa ${masaParaMerge.id}) en vez de crear otra ADICIONAL`);
        }
      }

      // Si ya está COMPLETADA o en producción: crear masa ADICIONAL con código único
      // No omitir — puede ser una OV genuinamente nueva para el mismo tipo de masa
      if (estaCompletada && !masaParaMerge) {
        logger.info(`Tipo ${tipoMasa} ya COMPLETADA (masa ${masaExistente.id}) — nueva OV, se creará masa ADICIONAL`);
      }
      if (estaEnProduccion && !masaParaMerge) {
        logger.info(`Tipo ${tipoMasa} ya en fase ${masaExistente.fase_actual} — creando masa ADICIONAL`);
        // continuar el flujo normal de creación pero marcando es_adicional=true
        // (se aplica más abajo en el INSERT)
      }

      // Si ya existe una masa (original o ADICIONAL) en PLANIFICACION sin aprobar (forzar=false):
      // registrar OVs nuevas en productos_por_masa_ov y recalcular totales en productos_por_masa
      if (masaParaMerge && !forzar) {
        const masaIdExistente = masaParaMerge.id;
        let ovsNuevas = 0;

        for (const prod of grupo.productos) {
          // Obtener o crear fila agregada en productos_por_masa
          const ppmResult = await client.query(
            `SELECT id FROM productos_por_masa
             WHERE masa_id = $1 AND sap_item_code = $2`,
            [masaIdExistente, prod.itemCode]
          );

          let productoMasaId;
          if (ppmResult.rows.length === 0) {
            // Producto nuevo en esta masa — insertar fila agregada
            const atrMaestro = atributosMaestroPorItemCode[prod.itemCode];
            const insertPPM = await client.query(
              `INSERT INTO productos_por_masa (
                 masa_id, producto_codigo, producto_nombre, presentacion,
                 gramaje_unitario, unidades_pedidas, unidades_programadas,
                 kilos_pedidos, kilos_programados,
                 sap_item_code, unidades_por_paquete, cantidad_paquetes,
                 sap_doc_entry, sap_doc_num,
                 multiplo_divisor, unidades_ajustadas, unidades_excedente,
                 tamanio, forma, peso_masa_dividida, dias_vencimiento, requiere_formado
               ) VALUES ($1,$2,$3,'Por definir',$4,0,0,0,0,$5,$6,$7,$8,$9,$10,0,0,$11,$12,$13,$14,$15)
               RETURNING id`,
              [
                masaIdExistente,
                prod.itemCode, prod.descripcion,
                (kiloPorItemCode[prod.itemCode] || 0) * 1000,
                prod.itemCode,
                atrMaestro.unidadesPorPaquete,
                0,
                prod.docEntry, String(prod.docNum),
                atrMaestro.multiploDivisor,
                atrMaestro.tamanio,
                atrMaestro.forma,
                atrMaestro.pesoMasaDividida,
                atrMaestro.diasVencimiento,
                // requiere_formado: excepción — no existe columna equivalente en
                // sap_articulos (solo en productos_por_masa, migración 054). Se
                // mantiene como paso directo del valor de SAP (U_JZ_Formado) que ya
                // trae la respuesta de la OV, sin fallback/recalculo — no es el
                // mismo tipo de dato ambiguo que unidades_por_paquete.
                prod.esFormado || false,
              ]
            );
            productoMasaId = insertPPM.rows[0].id;
          } else {
            productoMasaId = ppmResult.rows[0].id;
          }

          // Registrar OV en productos_por_masa_ov — ON CONFLICT DO NOTHING garantiza idempotencia
          const ovInsert = await client.query(
            `INSERT INTO productos_por_masa_ov
               (producto_masa_id, masa_id, sap_doc_entry, sap_doc_num, sap_line_num, sap_item_code, unidades_pedidas, cantidad_abierta_sap)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (masa_id, sap_doc_entry, sap_line_num) DO NOTHING`,
            [productoMasaId, masaIdExistente, prod.docEntry, String(prod.docNum),
             prod.lineNum ?? 0, prod.itemCode, prod.unidadesPedidas, prod.cantidadAbierta ?? prod.unidadesPedidas]
          );
          if (ovInsert.rowCount > 0) ovsNuevas++;
        }

        // Recalcular totales en productos_por_masa desde productos_por_masa_ov
        // Esto garantiza que los totales siempre reflejan la suma real de OVs — nunca se acumulan
        const itemCodesGrupo = [...new Set(grupo.productos.map(p => p.itemCode))];
        for (const itemCode of itemCodesGrupo) {
          const totalesResult = await client.query(
            `SELECT
               COALESCE(SUM(unidades_pedidas), 0) AS total_unidades,
               COUNT(*) AS total_ovs
             FROM productos_por_masa_ov
             WHERE masa_id = $1 AND sap_item_code = $2`,
            [masaIdExistente, itemCode]
          );
          const totalUnidades = parseInt(totalesResult.rows[0].total_unidades);
          const kgPorPaquete = kiloPorItemCode[itemCode] || 0;
          // Dato maestro ya resuelto (ver atributosMaestroPorItemCode arriba) — no se
          // recalcula por su cuenta (antes: copia propia del fallback por nombre).
          const { multiploDivisor, unidadesPorPaquete } = atributosMaestroPorItemCode[itemCode];
          const cantidadPaquetes = unidadesPorPaquete > 0 ? totalUnidades / unidadesPorPaquete : totalUnidades;
          // FIX 2026-08-10: mismo criterio que en la creación de masa — el divisor
          // es de panes, no de paquetes.
          const panesTotal = totalUnidades * unidadesPorPaquete;
          const panesAjustados = (multiploDivisor > 0 && panesTotal % multiploDivisor !== 0)
            ? (Math.floor(panesTotal / multiploDivisor) + 1) * multiploDivisor
            : panesTotal;
          const unidadesAjustadas = multiploDivisor > 0
            ? Math.round(panesAjustados / unidadesPorPaquete)
            : totalUnidades;
          const unidadesExcedente = unidadesAjustadas - totalUnidades;

          // Hallazgo 5 (QA 2026-08-26): si el producto ya tenia delta_ajuste
          // fijado (paso por al menos una aprobacion previa -- solo posible
          // ahora que la fusion tambien opera sobre masas ya APROBADAS), hay
          // que resetearlo a NULL junto con el recalculo. Si no, la
          // re-aprobacion (que solo aplica el delta por defecto +2 a
          // productos con delta_ajuste IS NULL, masas.controller.js:531-563)
          // nunca vuelve a tocar este producto, y se pierde el ajuste sobre
          // el total nuevo en silencio -- reproducido en vivo en la prueba
          // de staging (masa 2062/PASPAQ05: programadas paso de 8 a 10,
          // debia terminar en 12 tras re-aprobar, delta_ajuste=1 lo bloquea).
          await client.query(
            `UPDATE productos_por_masa
             SET unidades_pedidas     = $1::integer,
                 unidades_programadas = $1::integer,
                 cantidad_paquetes    = $2::numeric,
                 kilos_pedidos        = $3,
                 kilos_programados    = $3,
                 unidades_ajustadas   = $4,
                 unidades_excedente   = $5,
                 delta_ajuste         = NULL,
                 updated_at           = NOW()
             WHERE masa_id = $6 AND sap_item_code = $7`,
            [totalUnidades, cantidadPaquetes, kgPorPaquete * totalUnidades,
             unidadesAjustadas, unidadesExcedente,
             masaIdExistente, itemCode]
          );
        }

        // Fase 4 (12-ago-2026): simulación de grupo tras recalcular
        // totales — acotado a este bloque de merge, sin tocar la lógica
        // de consolidación de OVs de arriba (B1, ya resuelto).
        const productosSimulacionResult = await client.query(
          `SELECT id, producto_nombre, tamanio, forma, multiplo_divisor,
                  unidades_por_paquete, unidades_programadas
           FROM productos_por_masa
           WHERE masa_id = $1`,
          [masaIdExistente]
        );
        const ajustesGrupoMerge = simularAjusteDivisorPorGrupo(productosSimulacionResult.rows, tipoMasa);
        for (const ajuste of ajustesGrupoMerge) {
          await client.query(
            `UPDATE productos_por_masa
             SET unidades_programadas   = $1::integer,
                 kilos_programados      = gramaje_unitario * $1::integer / 1000.0,
                 cantidad_paquetes      = $1::integer,
                 origen_ajuste_divisor  = 'MERGE_OV',
                 unidades_ajuste_grupal = unidades_ajuste_grupal + $2::integer,
                 updated_at             = NOW()
             WHERE id = $3`,
            [ajuste.unidadesProgramadasNuevas, ajuste.deltaPaquetes, ajuste.productoId]
          );
        }
        if (ajustesGrupoMerge.length > 0) {
          logger.info(`Tipo ${tipoMasa} — simulación de grupo (Fase 4) ajustó ${ajustesGrupoMerge.length} producto(s) al mergear OV nueva en masa ${masaIdExistente}.`);
        }

        // Actualizar contadores de la masa
        await client.query(
          `UPDATE masas_produccion
           SET total_productos = (SELECT COUNT(DISTINCT sap_item_code) FROM productos_por_masa_ov WHERE masa_id = $1),
               total_ordenes   = (SELECT COUNT(DISTINCT sap_doc_entry)  FROM productos_por_masa_ov WHERE masa_id = $1),
               updated_at      = NOW()
           WHERE id = $1`,
          [masaIdExistente]
        );

        await recalcularTotalesMasa(masaIdExistente, client);

        // Hallazgo 5: si la masa que recibió la fusión ya estaba APROBADA,
        // reabrir la aprobación — alguien tiene que revisarla de nuevo con el
        // producto nuevo ya sumado. Revierte exactamente lo que aprobarMasaCore
        // fija al aprobar (masas.controller.js: estado/aprobado_por/aprobado_en
        // y progreso_fases PLANIFICACION/EMPAQUE), dejándola en el mismo estado
        // que una masa recién creada sin aprobar.
        if (mergeRequiereReapertura) {
          await client.query(
            `UPDATE masas_produccion
             SET estado = 'PLANIFICACION', aprobado_por = NULL, aprobado_en = NULL, updated_at = NOW()
             WHERE id = $1`,
            [masaIdExistente]
          );
          await client.query(
            `UPDATE progreso_fases SET estado = 'EN_PROGRESO', updated_at = NOW()
             WHERE masa_id = $1 AND fase = 'PLANIFICACION'`,
            [masaIdExistente]
          );
          await client.query(
            `UPDATE progreso_fases SET estado = 'BLOQUEADA', updated_at = NOW()
             WHERE masa_id = $1 AND fase = 'EMPAQUE'`,
            [masaIdExistente]
          );
          logger.info(`Tipo ${tipoMasa} — masa ${masaIdExistente} reabierta a PLANIFICACION tras fusionar OV nueva (estaba APROBADA)`);
        }

        logger.info(`Tipo ${tipoMasa} en PLANIFICACION — ${ovsNuevas} OVs nuevas registradas en masa ${masaIdExistente}`);
        masasCreadas.push({
          id: masaIdExistente,
          uuid: masaParaMerge.uuid,
          codigo: masaParaMerge.codigo_masa,
          tipo_masa: tipoMasa,
          accion: mergeRequiereReapertura ? 'ACTUALIZADA_REABIERTA' : 'ACTUALIZADA',
          ovs_nuevas: ovsNuevas
        });

        ordenCounter++;
        continue; // no crear masa nueva
      }

      // Omitir tipos que ya están en producción con forzar=true (comportamiento anterior)
      if (tiposMasaEnProceso.includes(tipoMasa) && forzar) {
        masasOmitidas.push(tipoMasa);
        logger.info(`Tipo de masa OMITIDO (ya en producción, forzar=true): ${tipoMasa}`);
        ordenCounter++;
        continue;
      }

      const codigoMasa = `MASA-OV-${fechaProduccion.replace(/-/g, '')}-${String(ordenCounter).padStart(3, '0')}`;
      const porcentajeMerma = 5.0;

      const docEntriesUnicos = [...new Set(grupo.productos.map(p => p.docEntry))];
      const esRepeticion = Boolean(grupo.productos.some(p => p.series === 89));

      // Determinar si es masa adicional (tipo ya en producción o completada, forzar=false)
      const esAdicional = Boolean((estaEnProduccion || estaCompletada) && !forzar);
      const codigoMasaFinal = esAdicional
        ? `${codigoMasa}-ADICIONAL`
        : codigoMasa;

      let masaResult;
      try {
        masaResult = await client.query(
          `INSERT INTO masas_produccion (
             codigo_masa, tipo_masa, nombre_masa, fecha_produccion,
             total_kilos_base, total_kilos_con_merma, porcentaje_merma, factor_absorcion_usado,
             estado, fase_actual,
             fecha_sap_referencia, total_ordenes, total_productos, es_repeticion,
             es_adicional, masa_adicional_referencia_id
           ) VALUES ($1, $2, $3, $4, 0, 0, $5, $6, 'PLANIFICACION', 'PLANIFICACION', $7, $8, $9, $10, $11, $12)
           RETURNING id, uuid, codigo_masa`,
          [
            codigoMasaFinal,
            tipoMasa,
            tipoMasa,
            fechaProduccion,
            porcentajeMerma,
            factorAbsorcion,
            fechaProduccion,
            docEntriesUnicos.length,
            grupo.productos.length,
            esRepeticion,
            esAdicional,
            esAdicional ? masaExistente.id : null
          ]
        );
      } catch (insertErr) {
        if (insertErr.code === '23505' && insertErr.constraint === 'uq_masa_tipo_fecha') {
          // Otra transacción concurrente ya creó esta masa — recuperarla y agregar productos
          logger.warn(`Race condition detectada para tipo ${tipoMasa} — masa ya creada por transacción concurrente, recuperando`);
          const masaRecuperadaResult = await client.query(
            `SELECT id, uuid, codigo_masa FROM masas_produccion
             WHERE DATE(fecha_produccion) = $1
               AND tipo_masa = $2
               AND es_repeticion = $3
               AND es_subdivision = false
               AND es_adicional = false
               AND masa_padre_id IS NULL
               AND estado != 'CANCELADA'
             ORDER BY id DESC LIMIT 1`,
            [fechaProduccion, tipoMasa, esRepeticionGrupo]
          );
          if (masaRecuperadaResult.rows.length === 0) throw insertErr;
          masaResult = masaRecuperadaResult;
        } else {
          throw insertErr;
        }
      }

      const masaId = masaResult.rows[0].id;

      // Insertar productos; ON CONFLICT acumula si el mismo ItemCode aparece en varias OV
      for (const prod of grupo.productos) {
        const unidadesPedidas = prod.unidadesPedidas || prod.cantidadPaquetes || 0;
        // Dato maestro ya resuelto (ver atributosMaestroPorItemCode arriba) — no se
        // recalcula por su cuenta (antes: copia propia del fallback por nombre).
        const { multiploDivisor, unidadesPorPaquete: unidadesPorPaqueteCalc } = atributosMaestroPorItemCode[prod.itemCode];
        // FIX 2026-08-10: el multiplo_divisor es un divisor de PANES (piezas), no de
        // paquetes. Hay que llevar paquetes -> panes, redondear panes al multiplo,
        // y volver a paquetes. Validado contra 55 combinaciones reales: divisor
        // siempre es multiplo exacto de unidadesPorPaquete, asi que el resultado
        // siempre es un entero.
        const panesPedidos = unidadesPedidas * unidadesPorPaqueteCalc;
        const panesAjustados = (multiploDivisor > 0 && panesPedidos % multiploDivisor !== 0)
          ? (Math.floor(panesPedidos / multiploDivisor) + 1) * multiploDivisor
          : panesPedidos;
        const unidadesAjustadas = multiploDivisor > 0
          ? Math.round(panesAjustados / unidadesPorPaqueteCalc)
          : unidadesPedidas;
        const unidadesExcedente = unidadesAjustadas - unidadesPedidas;

        await client.query(
          `INSERT INTO productos_por_masa (
             masa_id, producto_codigo, producto_nombre, presentacion,
             gramaje_unitario,
             unidades_pedidas, unidades_programadas, kilos_pedidos, kilos_programados,
             sap_item_code, unidades_por_paquete, cantidad_paquetes, sap_doc_entry, sap_doc_num,
             multiplo_divisor, unidades_ajustadas, unidades_excedente,
             tamanio, forma, peso_masa_dividida, dias_vencimiento, requiere_formado
           ) VALUES ($1, $2, $3, 'Por definir', $4, $5, $5, $6, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
           ON CONFLICT (masa_id, sap_item_code) DO UPDATE SET
             tamanio               = COALESCE(EXCLUDED.tamanio, productos_por_masa.tamanio),
             forma                 = COALESCE(EXCLUDED.forma, productos_por_masa.forma),
             peso_masa_dividida    = COALESCE(EXCLUDED.peso_masa_dividida, productos_por_masa.peso_masa_dividida),
             dias_vencimiento      = COALESCE(EXCLUDED.dias_vencimiento, productos_por_masa.dias_vencimiento),
             requiere_formado      = COALESCE(EXCLUDED.requiere_formado, productos_por_masa.requiere_formado),
             unidades_por_paquete = EXCLUDED.unidades_por_paquete,
             unidades_pedidas     = productos_por_masa.unidades_pedidas     + EXCLUDED.unidades_pedidas,
             unidades_programadas = productos_por_masa.unidades_programadas + EXCLUDED.unidades_programadas,
             cantidad_paquetes    = productos_por_masa.cantidad_paquetes    + EXCLUDED.cantidad_paquetes,
             kilos_pedidos        = productos_por_masa.kilos_pedidos        + EXCLUDED.kilos_pedidos,
             kilos_programados    = productos_por_masa.kilos_programados    + EXCLUDED.kilos_programados,
             multiplo_divisor     = EXCLUDED.multiplo_divisor,
             unidades_ajustadas   = CASE
               WHEN EXCLUDED.multiplo_divisor > 0 AND EXCLUDED.unidades_por_paquete > 0 THEN
                 ROUND(
                   (
                     CEIL(
                       ((productos_por_masa.unidades_programadas + EXCLUDED.unidades_programadas) * EXCLUDED.unidades_por_paquete)
                       / EXCLUDED.multiplo_divisor::numeric
                     ) * EXCLUDED.multiplo_divisor
                   ) / EXCLUDED.unidades_por_paquete
                 )
               ELSE (productos_por_masa.unidades_programadas + EXCLUDED.unidades_programadas)
             END,
             unidades_excedente   = CASE
               WHEN EXCLUDED.multiplo_divisor > 0 AND EXCLUDED.unidades_por_paquete > 0 THEN
                 ROUND(
                   (
                     CEIL(
                       ((productos_por_masa.unidades_programadas + EXCLUDED.unidades_programadas) * EXCLUDED.unidades_por_paquete)
                       / EXCLUDED.multiplo_divisor::numeric
                     ) * EXCLUDED.multiplo_divisor
                   ) / EXCLUDED.unidades_por_paquete
                 ) - (productos_por_masa.unidades_programadas + EXCLUDED.unidades_programadas)
               ELSE 0
             END`,
          [
            masaId,
            prod.itemCode,                                          // $2 producto_codigo
            prod.descripcion,                                       // $3 producto_nombre
            kiloPorItemCode[prod.itemCode] * 1000, // $4 gramaje_unitario por paquete (g)
            prod.unidadesPedidas,                                   // $5 unidades_pedidas = paquetes
            kiloPorItemCode[prod.itemCode] * prod.unidadesPedidas, // $6 kilos
            prod.itemCode,                                          // $7 sap_item_code
            unidadesPorPaqueteCalc,                                 // $8 unidades_por_paquete — ya resuelto (sap_articulos)
            prod.cantidadPaquetes,                                  // $9
            prod.docEntry,                                          // $10
            String(prod.docNum),                                    // $11
            multiploDivisor,                                        // $12 — ya resuelto (sap_articulos)
            unidadesAjustadas,                                      // $13
            unidadesExcedente,                                      // $14
            atributosMaestroPorItemCode[prod.itemCode].tamanio,          // $15 — ya resuelto (sap_articulos)
            atributosMaestroPorItemCode[prod.itemCode].forma,           // $16 — ya resuelto (sap_articulos)
            atributosMaestroPorItemCode[prod.itemCode].pesoMasaDividida, // $17 — ya resuelto (sap_articulos)
            atributosMaestroPorItemCode[prod.itemCode].diasVencimiento, // $18 — ya resuelto (sap_articulos)
            // requiere_formado: excepción — no existe columna equivalente en
            // sap_articulos (solo en productos_por_masa, migración 054). Se
            // mantiene como paso directo del valor de SAP (U_JZ_Formado).
            prod.esFormado || false,                                // $19
          ]
        );
      }

      // Registrar OVs en productos_por_masa_ov para trazabilidad e idempotencia
      for (const prod of grupo.productos) {
        const ppmRow = await client.query(
          `SELECT id FROM productos_por_masa WHERE masa_id = $1 AND sap_item_code = $2`,
          [masaId, prod.itemCode]
        );
        if (ppmRow.rows.length > 0) {
          await client.query(
            `INSERT INTO productos_por_masa_ov
               (producto_masa_id, masa_id, sap_doc_entry, sap_doc_num, sap_line_num, sap_item_code, unidades_pedidas, cantidad_abierta_sap)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (masa_id, sap_doc_entry, sap_line_num) DO NOTHING`,
            [ppmRow.rows[0].id, masaId, prod.docEntry, String(prod.docNum),
             prod.lineNum ?? 0, prod.itemCode, prod.unidadesPedidas, prod.cantidadAbierta ?? prod.unidadesPedidas]
          );
        }
      }

      // Calcular total_kilos_base: kg/paquete (BOM) × paquetes pedidos
      // kiloPorItemCode ya está en kg/paquete — NO multiplicar por unidadesPorPaquete
      const totalKilosBase = grupo.productos.reduce((sum, prod) => {
        const paquetes = prod.unidadesPedidas || 0;
        return sum + (kiloPorItemCode[prod.itemCode] || 0) * paquetes;
      }, 0);
      const totalKilosConMerma = totalKilosBase * (1 + porcentajeMerma / 100);

      // Actualizar masas_produccion con los kilos reales calculados desde BOM
      await client.query(
        `UPDATE masas_produccion
         SET total_kilos_base = $1, total_kilos_con_merma = $2
         WHERE id = $3`,
        [totalKilosBase, totalKilosConMerma, masaId]
      );

      logger.info(`Masa ${masaId} (${tipoMasa}): ${totalKilosBase.toFixed(2)} kg base calculados desde BOM`);

      // ── Poblar ingredientes_masa desde BOM (MP grupo 181 + empaque grupo 182) ──

      // Acumular ingredientes sumando cantidades × unidades de cada producto
      const ingredientesMap = {}; // key: item_code_comp
      for (const prod of grupo.productos) {
        const unidadesProducto = prod.unidadesPedidas || prod.cantidadPaquetes || 0;

        const bomIngResult = await client.query(
          `SELECT item_code_comp, item_name_comp, cantidad, uom, es_empaque,
                  grupo_sap, es_decoracion
             FROM sap_bom_componentes
             WHERE item_code_padre = $1
             AND (grupo_sap = 181 OR grupo_sap = 182)`,
          [prod.itemCode]
        );

        for (const ing of bomIngResult.rows) {
          // BOM tiene cantidades por paquete para todo (MP y empaque)
          // Ambos multiplican por unidades pedidas (paquetes)
          const cantidadTotal = parseFloat(ing.cantidad) * unidadesProducto;
          if (ingredientesMap[ing.item_code_comp]) {
            ingredientesMap[ing.item_code_comp].cantidad_kilos += cantidadTotal;
          } else {
            ingredientesMap[ing.item_code_comp] = {
              item_code_comp: ing.item_code_comp,
              item_name_comp: ing.item_name_comp,
              cantidad_kilos: cantidadTotal,
              uom:            ing.uom,
              es_empaque:     ing.es_empaque,
              es_decoracion:  ing.es_decoracion || false,
            };
          }
        }
      }

      // Insertar ingredientes en ingredientes_masa
      let ordenIng = 1;
      for (const ing of Object.values(ingredientesMap)) {
        // Empaque: cantidad en su UOM original (Und, R, etc.) — no convertir a gramos
        // MP: cantidad en kg → convertir a gramos para visualización
        const cantidadGramos = ing.es_empaque ? ing.cantidad_kilos : ing.cantidad_kilos * 1000;
        await client.query(
          `INSERT INTO ingredientes_masa (
             masa_id, ingrediente_sap_code, ingrediente_nombre,
             orden_visualizacion, porcentaje_panadero,
             cantidad_gramos, cantidad_kilos, uom,
             es_harina, es_agua, es_prefermento, es_empaque, es_decoracion
           ) VALUES ($1, $2, $3, $4, 0, $5, $6, $7, false, false, false, $8, $9)`,
          [
            masaId,
            ing.item_code_comp,
            ing.item_name_comp,
            ordenIng++,
            cantidadGramos,
            ing.cantidad_kilos,
            ing.uom || 'Kg',
            ing.es_empaque || false,
            ing.es_decoracion || false,
          ]
        );
      }
      logger.info(`Masa ${masaId}: ${Object.keys(ingredientesMap).length} ingredientes poblados desde BOM`);
      // ── Fin población ingredientes_masa ──────────────────────────────

      // Crear registros de progreso para todas las fases
      const fases = ['PLANIFICACION', 'PESAJE', 'AMASADO', 'DIVISION', 'FORMADO', 'FERMENTACION', 'HORNEADO', 'EMPAQUE'];
      for (let i = 0; i < fases.length; i++) {
        await client.query(
          `INSERT INTO progreso_fases (masa_id, fase, estado, porcentaje_completado)
           VALUES ($1, $2, $3, 0)`,
          [masaId, fases[i], i === 0 ? 'EN_PROGRESO' : 'BLOQUEADA']
        );
      }

      masasCreadas.push({
        id: masaId,
        uuid: masaResult.rows[0].uuid,
        codigo: codigoMasa,
        tipo_masa: tipoMasa,
        ordenes: docEntriesUnicos.length,
        productos: grupo.productos.length
      });

      ordenCounter++;
    }

    await client.query('COMMIT');

    // Marcar en SAP las OV sincronizadas (U_JZ_TxOP=SI) — fuera de la transacción
    // Postgres porque es llamada externa a SAP. No bloqueante: un PATCH individual
    // que falle no debe interrumpir la respuesta al usuario.
    if (docEntriesSincronizados.size > 0) {
      await sapService.marcarOvsSincronizadasHANA([...docEntriesSincronizados]);
    }

    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, request_payload, response_payload)
       VALUES ('ORDENES_VENTA', 'SUCCESS', $1, $2)`,
      [
        JSON.stringify({ fecha: fechaProduccion }),
        JSON.stringify({ productos_procesados: productos.length, masas_creadas: masasCreadas.length })
      ]
    );

    logger.info(`Sync OV completada: ${masasCreadas.length} masas creadas`);

    res.json({
      success: true,
      message: 'Sincronización desde OV completada exitosamente',
      data: {
        fecha_produccion: fechaProduccion,
        productos_procesados: productos.length,
        masas_creadas: masasCreadas.length,
        masas_preservadas: tiposMasaEnProceso.length,
        masas: masasCreadas,
        advertencia: masasOmitidas.length > 0
          ? `Los siguientes tipos ya están en producción y NO fueron re-sincronizados: ${masasOmitidas.join(', ')}`
          : null
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Error en sincronización OV:', sanitizeForLog(error));

    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, error_message)
       VALUES ('ORDENES_VENTA', 'ERROR', $1)`,
      [error.message]
    ).catch(err => logger.error('Error al guardar log:', err));

    res.status(500).json({
      success: false,
      message: 'Error al sincronizar desde OV SAP',
      error: error.message
    });
  } finally {
    client.release();
  }
};

/**
 * @desc    Test de conexión con SAP Service Layer
 * @route   GET /api/sap/test
 * @access  Private (Admin/Supervisor)
 */
const testConexionSAP = async (req, res, next) => {
  try {
    await sapService.login();
    logger.info(`Test SAP exitoso. Usuario: ${req.user.username}`);
    return res.json({
      success: true,
      message: 'Conexión con SAP Service Layer exitosa',
    });
  } catch (error) {
    logger.error('Error de conexión SAP:', sanitizeForLog(error));
    return res.status(500).json({
      success: false,
      message: 'No se pudo conectar con SAP Service Layer',
      error: error.message,
    });
  }
};

/**
 * @desc    Preview de OV SAP sin sincronizar (solo lectura, sin tocar BD)
 * @route   GET /api/sap/ordenes-ov
 * @access  Private
 */
const getOrdenesVenta = async (req, res, next) => {
  const { fecha } = req.query;
  const fechaConsulta = fecha || new Date().toISOString().split('T')[0];

  try {
    const productos = await sapService.getDatosParaSincronizacion(fechaConsulta);

    const agrupado = productos.reduce((acc, p) => {
      if (!acc[p.tipoMasa]) {
        acc[p.tipoMasa] = { tipoMasa: p.tipoMasa, productos: [], totalUnidades: 0, totalKilos: 0 };
      }
      acc[p.tipoMasa].productos.push(p);
      acc[p.tipoMasa].totalUnidades += p.cantidadPaquetes;
      acc[p.tipoMasa].totalKilos += p.kilosPedidos;
      return acc;
    }, {});

    return res.json({
      success: true,
      data: {
        fecha: fechaConsulta,
        total_productos: productos.length,
        masas: Object.values(agrupado),
      },
    });
  } catch (error) {
    logger.error('Error obteniendo OV de SAP:', sanitizeForLog(error));
    return res.status(500).json({
      success: false,
      message: 'Error consultando SAP',
      error: error.message,
    });
  }
};

/**
 * Núcleo de sincronización de tipos de masa (@JZ_TIPOMASA → catalogo_tipos_masa).
 * Compartido entre el endpoint manual /sincronizar-tipos-masa y el paso automático
 * al inicio de /sincronizar-bom.
 */
const syncTiposMasaCore = async () => {
  const tiposSAP = await sapService.getTiposMasa();

  if (tiposSAP.length === 0) {
    return { totalSap: 0, insertados: 0, yaExistian: 0 };
  }

  let insertados = 0;
  let yaExistian = 0;

  for (const tipo of tiposSAP) {
    if (!tipo.code || !tipo.name) continue;
    const pesoMaxDiv = tipo.maxDiv; // NULL si Kevin no lo ha cargado aún en SAP
    const result = await db.query(
      `INSERT INTO catalogo_tipos_masa (codigo_sap, tipo_masa, nombre_masa, peso_maximo_division)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (codigo_sap) DO UPDATE SET
         peso_maximo_division = EXCLUDED.peso_maximo_division
       RETURNING (xmax = 0) AS es_insercion`,
      [tipo.code, tipo.code, tipo.name, pesoMaxDiv]
    );
    if (result.rows[0]?.es_insercion) {
      insertados++;
      logger.info(`Tipo de masa insertado: ${tipo.code} - ${tipo.name}`);
    } else {
      yaExistian++;
    }
  }

  return { totalSap: tiposSAP.length, insertados, yaExistian };
};

/**
 * @desc    Sincronizar tipos de masa desde SAP (@JZ_TIPOMASA → catalogo_tipos_masa)
 *          Acción manual — el mismo core corre automáticamente al inicio de /sincronizar-bom.
 * @route   POST /api/sap/sincronizar-tipos-masa
 * @access  Private (Admin/Supervisor)
 */
const sincronizarTiposMasa = async (req, res, next) => {
  try {
    logger.info('Iniciando sincronización de tipos de masa desde SAP...');
    const { totalSap, insertados, yaExistian } = await syncTiposMasaCore();
    if (totalSap === 0) {
      return res.json({
        success: true,
        message: 'SAP no retornó tipos de masa',
        data: { total_sap: 0, insertados: 0, ya_existian: 0 },
      });
    }
    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, request_payload, response_payload)
       VALUES ('TIPOS_MASA', 'SUCCESS', $1, $2)`,
      [
        JSON.stringify({}),
        JSON.stringify({ total_sap: totalSap, insertados, ya_existian: yaExistian }),
      ]
    );

    logger.info(`Sync tipos de masa: ${insertados} nuevos, ${yaExistian} ya existían`);

    return res.json({
      success: true,
      message: `Sincronización completada: ${insertados} tipos nuevos, ${yaExistian} ya existían`,
      data: { total_sap: totalSap, insertados, ya_existian: yaExistian },
    });
  } catch (error) {
    logger.error('Error sincronizando tipos de masa:', sanitizeForLog(error));

    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, error_message)
       VALUES ('TIPOS_MASA', 'ERROR', $1)`,
      [error.message]
    ).catch(err => logger.error('Error al guardar log:', err));

    return res.status(500).json({
      success: false,
      message: 'Error al sincronizar tipos de masa',
      error: error.message,
    });
  }
};

/**
 * Núcleo de la sincronización de BOM — reutilizado por el endpoint/cron
 * (sincronizarBOM) y por la resincronización puntual desde una masa bloqueada
 * (resincronizarMasa). Lanza ante cualquier error de SAP/consulta: nunca borra
 * nada en ese caso. Devuelve el resumen que el endpoint responde y registra.
 *
 * Regla de negocio: sap_bom_componentes es ESPEJO de SAP.
 *   - Artículo que SAP devolvió SIN líneas de BOM → se borra su BOM en Orbit.
 *   - Sync completo: padres que ya no vienen en el universo de SAP → se borran.
 *   - Sync puntual: solo se tocan los ítems del filtro.
 *   - Componente repetido en SAP → Orbit SUMA las cantidades (es el mismo insumo).
 */
// Freno de seguridad del sync COMPLETO: si el espejo fuera a borrar la BOM de más de este
// número de padres (fuera del universo de SAP), no borra ninguno y lo reporta.
const MAX_PADRES_HUERFANOS_POR_SYNC = 25;

const sincronizarBOMCore = async (itemCodesFiltro) => {
  const esSyncPuntual = !!(itemCodesFiltro && itemCodesFiltro.length > 0);

  logger.info(
    esSyncPuntual
      ? `Iniciando sincronización puntual de BOM para: ${itemCodesFiltro.join(', ')}`
      : 'Iniciando sincronización de BOM desde SAP...'
  );

  // 0. Sincronizar tipos de masa primero (peso_maximo_division) — no crítico,
  //    si falla no debe tumbar el resto de la sincronización de BOM.
  //    Se omite en sync puntual: no aplica a un ítem específico.
  if (!esSyncPuntual) {
    try {
      const tiposMasaResult = await syncTiposMasaCore();
      logger.info(`Tipos de masa (dentro de BOM sync): ${tiposMasaResult.insertados} nuevos, ${tiposMasaResult.yaExistian} actualizados/ya existían`);
    } catch (tiposMasaErr) {
      logger.warn(`Sincronización de tipos de masa falló dentro de BOM sync (no crítico): ${tiposMasaErr.message}`);
    }
  }

  // 1. Traer artículos con tipo de masa desde SAP (todos, o solo el filtro puntual).
  //    Si esta llamada falla, lanza: NO se borra nada (un error de SAP no es "sin BOM").
  const usarHana = process.env.SAP_READ_MODE === 'hana';
  let articulos = usarHana
    ? await sapService.getArticulosConTipoMasaConBOMHANA(itemCodesFiltro)
    : await sapService.getArticulosConTipoMasa();

  if (!usarHana && esSyncPuntual) {
    // Service Layer no soporta filtro nativo aquí: se filtra en memoria tras traer todo.
    articulos = articulos.filter(a => itemCodesFiltro.includes(String(a.itemCode).toUpperCase()));
  }

  const itemCodesNoEncontrados = esSyncPuntual
    ? itemCodesFiltro.filter(c => !articulos.some(a => String(a.itemCode).toUpperCase() === c))
    : [];

  let bomEliminadas = 0;
  const eliminarBOMDePadre = async (padre, motivo) => {
    const del = await db.query(`DELETE FROM sap_bom_componentes WHERE item_code_padre = $1`, [padre]);
    if (del.rowCount > 0) {
      bomEliminadas++;
      logger.info(`BOM sync: BOM de ${padre} eliminada de Orbit (${del.rowCount} componentes) — ${motivo}`);
    }
  };

  if (articulos.length === 0) {
    // Sync puntual con SAP respondiendo bien: el ítem no está activo/con tipo de masa en SAP.
    // Su BOM en Orbit ya no es espejo de nada → se elimina. En sync completo con universo
    // vacío NO se borra nada (una respuesta vacía no se interpreta como "SAP no tiene BOM").
    if (esSyncPuntual) {
      for (const c of itemCodesNoEncontrados) await eliminarBOMDePadre(c, 'ítem sin tipo de masa / inactivo en SAP');
    }
    return {
      vacio: true,
      message: esSyncPuntual
        ? 'Ninguno de los códigos indicados tiene tipo de masa configurado en SAP'
        : 'SAP no retornó artículos con tipo de masa configurado',
      data: {
        articulos_procesados: 0, bom_sincronizados: 0, sin_bom: 0,
        bom_eliminadas: bomEliminadas, componentes_consolidados: 0,
        item_codes_no_encontrados: itemCodesNoEncontrados,
      },
    };
  }

  let articulosUpserted = 0;
  let bomSincronizados  = 0;
  let sinBOM            = 0;
  let componentesConsolidados = 0;
  const errores         = [];

  for (const articulo of articulos) {
    try {
      // Dato maestro del artículo YA NO se escribe aquí — sincronizarBOM solo escribe
      // listas de materiales (sap_bom_componentes). El único dueño de sap_articulos es
      // sincronizarInventarioMP (sesión 2026-08-20, sección 3.8).
      articulosUpserted++;

      // 2. Obtener BOM del artículo — ya viene incluido si usamos HANA.
      //    En Service Layer getBOM devuelve null SOLO para -2028 (sin BOM); cualquier
      //    otro error lanza y cae al catch de abajo (no se borra nada).
      const bomLines = usarHana
        ? (articulo.bom || []).map(c => ({
            ItemCode: c.itemCode, ItemName: c.itemName, Quantity: c.quantity,
            Warehouse: c.warehouse, IssueMethod: c.issueMethod, VisualOrder: c.visualOrder,
          }))
        : await sapService.getBOM(articulo.itemCode);

      if (!bomLines || bomLines.length === 0) {
        sinBOM++;
        // SAP respondió OK y el artículo no tiene lista de materiales → espejo: se borra.
        await eliminarBOMDePadre(articulo.itemCode, 'SAP no tiene lista de materiales para el artículo');
        continue;
      }

      // 3. Obtener UoM e ItemsGroupCode de todos los componentes — ya viene incluido si usamos HANA
      const uomMap = usarHana
        ? Object.fromEntries((articulo.bom || []).map(c => [
            c.itemCode, { uom: c.uom, grupoSap: c.grupoSap, esDecoracion: c.esDecoracion },
          ]))
        : await sapService.getItemsUoM(bomLines.map(l => l.ItemCode));

      // 3a. Consolidar componentes repetidos: el mismo insumo en varias líneas de la BOM
      //     se SUMA (visual_order = el menor; warehouse e issue_method de la primera línea).
      //     Sin esto, el UNIQUE (padre, componente) + ON CONFLICT dejaba solo la última línea.
      const porComponente = new Map();
      for (const line of bomLines) {
        const cant = Number(line.Quantity) || 0;
        const orden = line.VisualOrder || 0;
        const previo = porComponente.get(line.ItemCode);
        if (!previo) {
          porComponente.set(line.ItemCode, { line: { ...line, Quantity: cant, VisualOrder: orden }, cantidades: [cant] });
        } else {
          previo.line.Quantity += cant;
          previo.line.VisualOrder = Math.min(previo.line.VisualOrder, orden);
          previo.cantidades.push(cant);
        }
      }
      for (const [comp, v] of porComponente) {
        v.line.Quantity = Math.round(v.line.Quantity * 1e6) / 1e6;
        if (v.cantidades.length > 1) {
          componentesConsolidados++;
          logger.info(`BOM sync: componente repetido consolidado — padre=${articulo.itemCode} componente=${comp} líneas=${v.cantidades.length} cantidades=[${v.cantidades.join(', ')}] suma=${v.line.Quantity}`);
        }
      }
      const lineasConsolidadas = [...porComponente.values()].map(v => v.line);
      const itemCodeComp = lineasConsolidadas.map(l => l.ItemCode);

      // 3b. Eliminar componentes que ya no existen en el BOM de SAP
      //     Esto garantiza que la DB quede idéntica a lo que dice SAP.
      const deleted = await db.query(
        `DELETE FROM sap_bom_componentes
         WHERE item_code_padre = $1
           AND item_code_comp != ALL($2::varchar[])`,
        [articulo.itemCode, itemCodeComp]
      );
      if (deleted.rowCount > 0) {
        logger.info(`BOM sync: eliminados ${deleted.rowCount} componentes obsoletos de ${articulo.itemCode}`);
      }

      // 4. Upsert de cada componente (ya consolidado) con uom y grupo_sap
      for (const line of lineasConsolidadas) {
        const uomInfo  = uomMap[line.ItemCode] || { uom: null, grupoSap: null, esDecoracion: false };
        const esEmpaque = uomInfo.grupoSap === 182;

        await db.query(
          `INSERT INTO sap_bom_componentes
             (item_code_padre, item_code_comp, item_name_comp,
              cantidad, warehouse, issue_method, visual_order,
              uom, grupo_sap, es_empaque, es_decoracion,
              synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CURRENT_TIMESTAMP)
           ON CONFLICT (item_code_padre, item_code_comp) DO UPDATE SET
             item_name_comp = EXCLUDED.item_name_comp,
             cantidad       = EXCLUDED.cantidad,
             warehouse      = EXCLUDED.warehouse,
             issue_method   = EXCLUDED.issue_method,
             visual_order   = EXCLUDED.visual_order,
             uom            = EXCLUDED.uom,
             grupo_sap      = EXCLUDED.grupo_sap,
             es_empaque     = EXCLUDED.es_empaque,
             es_decoracion  = EXCLUDED.es_decoracion,
             synced_at      = CURRENT_TIMESTAMP`,
          [
            articulo.itemCode,
            line.ItemCode,
            line.ItemName,
            line.Quantity,
            line.Warehouse,
            line.IssueMethod,
            line.VisualOrder || 0,
            uomInfo.uom,
            uomInfo.grupoSap,
            esEmpaque,
            uomInfo.esDecoracion,
          ]
        );
      }
      bomSincronizados++;

    } catch (err) {
      logger.error(`Error procesando BOM de ${articulo.itemCode}:`, err.message);
      errores.push({ itemCode: articulo.itemCode, error: err.message });
    }
  }

  // 4a. Espejo — BOM de padres que SAP ya no devuelve (se congelaron/desactivaron o dejaron
  //     de tener tipo de masa). Solo llega aquí si SAP respondió bien con un universo no vacío.
  //     Sync completo: todos los padres fuera del universo (con freno por tope).
  //     Sync puntual: solo los del filtro (sin tope).
  let frenoHuerfanas = null;
  try {
    if (esSyncPuntual) {
      for (const c of itemCodesNoEncontrados) await eliminarBOMDePadre(c, 'ítem fuera del universo de SAP (inactivo/sin tipo de masa)');
    } else {
      const codigosUniverso = articulos.map(a => a.itemCode);
      const candidatas = await db.query(
        `SELECT DISTINCT item_code_padre FROM sap_bom_componentes
         WHERE item_code_padre != ALL($1::varchar[])
         ORDER BY item_code_padre`,
        [codigosUniverso]
      );
      const padres = candidatas.rows.map(r => r.item_code_padre);
      if (padres.length > MAX_PADRES_HUERFANOS_POR_SYNC) {
        // Freno de seguridad: borrar tantos padres de una vez parece un universo de SAP
        // truncado o un filtro mal aplicado, no un cambio real. No se borra NADA; se deja
        // registro y se reporta en la respuesta para que el administrador lo revise.
        frenoHuerfanas = { total: padres.length, tope: MAX_PADRES_HUERFANOS_POR_SYNC, padres };
        logger.error(`BOM sync: borrado de BOM huérfanas FRENADO — ${padres.length} padres fuera del universo de SAP superan el tope de ${MAX_PADRES_HUERFANOS_POR_SYNC}. No se borró nada. Padres: ${padres.join(', ')}`);
        await db.query(
          `INSERT INTO sap_sync_log (tipo_operacion, estado, error_message, response_payload)
           VALUES ('BOM', 'ERROR', $1, $2)`,
          [
            `Borrado de BOM huérfanas frenado: ${padres.length} padres superan el tope de ${MAX_PADRES_HUERFANOS_POR_SYNC}`,
            JSON.stringify(frenoHuerfanas),
          ]
        );
      } else if (padres.length > 0) {
        await db.query(
          `DELETE FROM sap_bom_componentes WHERE item_code_padre = ANY($1::varchar[])`,
          [padres]
        );
        for (const p of padres) logger.info(`BOM sync: BOM de ${p} eliminada de Orbit — el artículo ya no está en el universo de SAP`);
        bomEliminadas += padres.length;
      }
    }
  } catch (espejoErr) {
    logger.error(`BOM sync: fallo eliminando BOM huérfanas: ${espejoErr.message}`);
    errores.push({ itemCode: '(huérfanas)', error: espejoErr.message });
  }

  // 4b. Propagar es_decoracion recién sincronizado a masas en PESAJE activo.
  //     Solo masas que aún no confirmaron ese ingrediente (pesado != true) — nunca
  //     se toca histórico ya pesado/confirmado. Aplica también hacia futuro porque
  //     cada sync de BOM vuelve a correr esta cascada.
  let ingredientesActualizados = 0;
  try {
    const cascadaResult = await db.query(
      `UPDATE ingredientes_masa im
       SET es_decoracion = sub.es_decoracion,
           updated_at = NOW()
       FROM (
         SELECT item_code_comp, bool_or(es_decoracion) AS es_decoracion
         FROM sap_bom_componentes
         GROUP BY item_code_comp
       ) sub, masas_produccion mp
       WHERE im.masa_id = mp.id
         AND im.ingrediente_sap_code = sub.item_code_comp
         AND mp.fase_actual = 'PESAJE'
         AND mp.estado NOT IN ('CANCELADA')
         AND im.pesado IS DISTINCT FROM true
         AND im.es_decoracion IS DISTINCT FROM sub.es_decoracion`
    );
    ingredientesActualizados = cascadaResult.rowCount;
    if (ingredientesActualizados > 0) {
      logger.info(`BOM sync: es_decoracion actualizado en ${ingredientesActualizados} ingrediente(s) de masas activas en PESAJE`);
    }
  } catch (cascadaErr) {
    // No crítico: si falla, el catálogo (sap_bom_componentes) igual quedó correcto
    // y aplicará a las próximas masas que se consoliden.
    logger.warn(`BOM sync: cascada a ingredientes_masa falló (no crítico): ${cascadaErr.message}`);
  }

  // 5. Registrar en log de sincronización
  await db.query(
    `INSERT INTO sap_sync_log (tipo_operacion, estado, request_payload, response_payload)
     VALUES ('BOM', 'SUCCESS', $1, $2)`,
    [
      JSON.stringify({}),
      JSON.stringify({
        articulos_procesados: articulosUpserted,
        bom_sincronizados:    bomSincronizados,
        sin_bom:              sinBOM,
        bom_eliminadas:       bomEliminadas,
        borrado_huerfanas_frenado: frenoHuerfanas,
        componentes_consolidados: componentesConsolidados,
        errores:              errores.length,
        ingredientes_actualizados: ingredientesActualizados,
        sync_puntual:         esSyncPuntual,
      }),
    ]
  );

  logger.info(`Sync BOM completada${esSyncPuntual ? ' (puntual)' : ''}: ${articulosUpserted} artículos, ${bomSincronizados} con BOM, ${sinBOM} sin BOM, ${bomEliminadas} BOM eliminadas, ${componentesConsolidados} componentes consolidados, ${ingredientesActualizados} ingredientes actualizados en masas activas`);

  return {
    vacio: false,
    message: (esSyncPuntual
      ? `Sincronización puntual completada: ${bomSincronizados} de ${itemCodesFiltro.length} código(s)`
      : `BOM sincronizado: ${bomSincronizados} artículos con lista de materiales`)
      + (frenoHuerfanas
        ? `. ATENCIÓN: no se borró ninguna BOM de artículos ausentes en SAP porque son ${frenoHuerfanas.total} (tope ${frenoHuerfanas.tope}); revise el registro de sincronización.`
        : ''),
    data: {
      articulos_procesados: articulosUpserted,
      bom_sincronizados:    bomSincronizados,
      sin_bom:              sinBOM,
      bom_eliminadas:       bomEliminadas,
      borrado_huerfanas_frenado: frenoHuerfanas,
      componentes_consolidados: componentesConsolidados,
      ingredientes_actualizados: ingredientesActualizados,
      item_codes_no_encontrados: itemCodesNoEncontrados,
      errores:              errores.length > 0 ? errores : undefined,
    },
  };
};

const normalizarItemsFiltro = (itemsParam) => (
  itemsParam
    ? (Array.isArray(itemsParam) ? itemsParam : String(itemsParam).split(','))
        .map(c => String(c).trim().toUpperCase())
        .filter(c => c.length > 0)
    : null
);

/**
 * @desc    Sincronizar Listas de Materiales (BOM) desde SAP
 *          Trae artículos con U_JZ_Tipos_Masa + sus ProductTrees y guarda
 *          ÚNICAMENTE la lista de materiales en sap_bom_componentes — el dato
 *          maestro del artículo (sap_articulos) es responsabilidad exclusiva de
 *          sincronizarInventarioMP (sesión 2026-08-20, sección 3.8).
 *          Espejo de SAP: elimina BOM que SAP ya no tiene y suma componentes repetidos.
 * @route   POST /api/sap/sincronizar-bom
 * @access  Private (Admin/Supervisor)
 */
const sincronizarBOM = async (req, res, next) => {
  try {
    // Filtro puntual opcional: { "items": "MP0029,MP0080" } sincroniza solo esos
    // artículos. sincronizarBOM solo trae la lista de materiales (sap_bom_componentes);
    // el dato maestro (sap_articulos) lo escribe sincronizarInventarioMP.
    const resultado = await sincronizarBOMCore(normalizarItemsFiltro(req?.body?.items));
    return res.json({ success: true, message: resultado.message, data: resultado.data });

  } catch (error) {
    logger.error('Error en sincronización BOM:', sanitizeForLog(error));

    await db.query(
      `INSERT INTO sap_sync_log (tipo_operacion, estado, error_message)
       VALUES ('BOM', 'ERROR', $1)`,
      [error.message]
    ).catch(err => logger.error('Error al guardar log:', err));

    return res.status(500).json({
      success: false,
      message: 'Error al sincronizar BOM desde SAP',
      error: error.message,
    });
  }
};

const LOCK_KEY_INVENTARIO_LOTES = 990001;

/**
 * Dato maestro de artículos PT (sap_articulos) desde SAP. Con filtro puntual solo
 * toca esos ítems; sin filtro es el universo completo y además inactiva los que SAP
 * ya no devuelve. Reutilizada por sincronizarInventarioMP (paso 3) y por
 * resincronizarMasa. `client` ya debe estar dentro de una transacción.
 * Devuelve la cantidad de artículos actualizados; lanza ante error de SAP.
 */
const actualizarArticulosPT = async (client, itemCodesFiltroPT) => {
  const esSyncPuntualPT = !!(itemCodesFiltroPT && itemCodesFiltroPT.length > 0);
  let articulosActualizados = 0;
  const articulosPT = await sapService.getArticulosConTipoMasa(itemCodesFiltroPT);
  for (const articulo of articulosPT) {
    await client.query(
      `INSERT INTO sap_articulos
         (item_code, item_name, tipo_masa, sales_qty_per_pack, gramaje, multiplo_divisor, tamanio, forma, peso_masa_dividida, dias_vencimiento, requiere_formado, campos_incompletos, activo, synced_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, true, NOW(), NOW())
       ON CONFLICT (item_code) DO UPDATE SET
         item_name          = EXCLUDED.item_name,
         tipo_masa          = EXCLUDED.tipo_masa,
         sales_qty_per_pack = EXCLUDED.sales_qty_per_pack,
         gramaje            = EXCLUDED.gramaje,
         multiplo_divisor   = EXCLUDED.multiplo_divisor,
         tamanio            = EXCLUDED.tamanio,
         forma              = EXCLUDED.forma,
         peso_masa_dividida = COALESCE(EXCLUDED.peso_masa_dividida, sap_articulos.peso_masa_dividida),
         dias_vencimiento   = COALESCE(EXCLUDED.dias_vencimiento, sap_articulos.dias_vencimiento),
         requiere_formado   = EXCLUDED.requiere_formado,
         campos_incompletos = EXCLUDED.campos_incompletos,
         activo             = true,
         synced_at          = NOW(),
         updated_at         = NOW()`,
      [
        articulo.itemCode,
        articulo.itemName,
        articulo.tipoMasa,
        articulo.salesQtyPerPack,
        articulo.gramaje,
        articulo.multiploDivisor || 0,
        articulo.tamanio,
        articulo.forma,
        articulo.pesoMasaDividida,
        articulo.diasVencimiento,
        // requiere_formado (migración 060): articulo.esFormado ya viene resuelto
        // de getArticulosConTipoMasa() (sap.service.js:736, misma fórmula que
        // sap.service.js:559 del flujo de OV) — no se reimplementa el parseo aquí.
        articulo.esFormado || false,
        // campos_incompletos (migración 061): detectado sobre el UDF crudo de
        // SAP (sap.service.js: detectarCamposIncompletos), no sobre el valor
        // ya resuelto con fallback — insumo para el bloqueo de aprobación por
        // dato maestro incompleto (masas.controller.js: aprobarMasaCore).
        articulo.camposIncompletos || [],
      ]
    );
    articulosActualizados++;
  }
  logger.info(`Inventario MP: ${articulosActualizados} artículos PT actualizados en sap_articulos`);

  // Marcar como inactivos los artículos que ya no vienen de SAP (antes vivía
  // en sincronizarBOM). Solo es seguro cuando articulosPT representa el
  // universo COMPLETO — con filtro puntual (itemCodesFiltroPT), articulosPT
  // trae 1-2 ítems nada más, y este UPDATE desactivaría por error todo el
  // resto de sap_articulos. Se salta explícitamente en sync puntual.
  if (!esSyncPuntualPT) {
    const itemCodesActivos = articulosPT.map(a => a.itemCode);
    if (itemCodesActivos.length > 0) {
      const inactivadosResult = await client.query(
        `UPDATE sap_articulos SET activo = false, updated_at = NOW()
         WHERE item_code != ALL($1::varchar[]) AND activo = true`,
        [itemCodesActivos]
      );
      if (inactivadosResult.rowCount > 0)
        logger.info(`Inventario MP: ${inactivadosResult.rowCount} artículos marcados inactivos (ya no están en SAP)`);
    }
  }

  // Sync puntual: un ítem pedido que SAP NO devolvió (inactivo/congelado/sin tipo de masa)
  // ya no es producible — se marca inactivo para que la regla R1 lo refleje de inmediato.
  if (esSyncPuntualPT) {
    const devueltos = new Set(articulosPT.map(a => String(a.itemCode).toUpperCase()));
    const ausentes = itemCodesFiltroPT.filter(c => !devueltos.has(c));
    if (ausentes.length > 0) {
      await client.query(
        `UPDATE sap_articulos SET activo = false, updated_at = NOW()
         WHERE item_code = ANY($1::varchar[]) AND activo = true`,
        [ausentes]
      );
      logger.info(`Dato maestro puntual: ${ausentes.join(', ')} no vienen de SAP — marcados inactivos`);
    }
  }

  return articulosActualizados;
};

const sincronizarInventarioMP = async (req, res, next) => {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    // Filtro puntual opcional (sesión 2026-08-21): { "items": "PANPAQ60" }
    // acota el paso 3 (dato maestro PT) a esos ItemCode en vez de los ~204
    // completos. Los pasos 1-2 (stock/lotes de materia prima) NO se acotan —
    // siguen corriendo completos siempre, con o sin `items` — no es lo que
    // pidió este cambio. Sin `items`, comportamiento idéntico al de hoy.
    const itemsParamPT = req?.body?.items;
    const itemCodesFiltroPT = itemsParamPT
      ? (Array.isArray(itemsParamPT) ? itemsParamPT : itemsParamPT.split(','))
          .map(c => String(c).trim().toUpperCase())
          .filter(c => c.length > 0)
      : null;
    const esSyncPuntualPT = !!(itemCodesFiltroPT && itemCodesFiltroPT.length > 0);

    const lockResult = await client.query(
      `SELECT pg_try_advisory_xact_lock($1) AS adquirido`,
      [LOCK_KEY_INVENTARIO_LOTES]
    );
    if (!lockResult.rows[0].adquirido) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: 'Ya hay una sincronización de inventario/lotes en curso. Intenta nuevamente en unos minutos.',
      });
    }
    logger.info(`Advisory lock adquirido para sincronización de inventario/lotes (key=${LOCK_KEY_INVENTARIO_LOTES})`);

    // Obtener todos los ítems MP del BOM
    const itemsResult = await client.query(
      `SELECT DISTINCT item_code_comp AS item_code
       FROM sap_bom_componentes
       WHERE grupo_sap = 181 AND es_empaque = false`
    );

    const todosItemCodes = itemsResult.rows.map(r => r.item_code);

    if (todosItemCodes.length === 0) {
      return res.json({
        success: true,
        message: 'No hay ítems de materia prima en BOM',
        data: { sincronizados: 0, lotes_sincronizados: 0 },
      });
    }

    // Siempre sincronizar lotes de todos los ítems MP presentes en cualquier masa activa
    // (PLANIFICACION → HORNEADO) para mantener stock consistente con SAP
    const activasResult = await client.query(
      `SELECT DISTINCT im.ingrediente_sap_code AS item_code
       FROM ingredientes_masa im
       JOIN masas_produccion mp ON im.masa_id = mp.id
       WHERE mp.fase_actual NOT IN ('EMPAQUE','COMPLETADA','CANCELADA')
       AND im.es_empaque = false
       AND im.ingrediente_sap_code IS NOT NULL`
    );
    let itemCodesLotes = activasResult.rows.length > 0
      ? activasResult.rows.map(r => r.item_code)
      : todosItemCodes;
    logger.info(`Sync lotes: ${itemCodesLotes.length} ítems de masas activas`);

    // Stock siempre sincroniza todos los ítems del BOM
    const itemCodes = todosItemCodes;

    // 1. Sincronizar stock y costo promedio
    const stocks = await sapService.getStockMateriaPrima(itemCodes);
    let sincronizados = 0;

    for (const [itemCode, datos] of Object.entries(stocks)) {
      if (!datos) continue;

      await client.query(
        `INSERT INTO sap_inventario_mp
           (item_code, item_name, uom, stock_almp, committed_almp, ordered_almp, costo_promedio, manage_batch_numbers, ultimo_sync)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (item_code) DO UPDATE SET
           item_name            = EXCLUDED.item_name,
           uom                  = EXCLUDED.uom,
           stock_almp           = EXCLUDED.stock_almp,
           committed_almp       = EXCLUDED.committed_almp,
           ordered_almp         = EXCLUDED.ordered_almp,
           costo_promedio       = EXCLUDED.costo_promedio,
           manage_batch_numbers = EXCLUDED.manage_batch_numbers,
           ultimo_sync          = NOW()`,
        [itemCode, datos.itemName, datos.uom, datos.stockAlmp,
         datos.committedAlmp, datos.orderedAlmp, datos.costoPromedio,
         datos.manageBatchNumbers ?? false]
      );
      sincronizados++;
    }

    // 2. Sincronizar lotes — solo ítems con manage_batch_numbers=true
    const itemCodesSinStock = [];
    const itemCodesConLotes = itemCodesLotes.filter(code => {
      const inv = stocks[code];
      const tieneBatch = inv && inv.manageBatchNumbers === true;
      if (tieneBatch && (inv.stockAlmp ?? 0) <= 0) {
        itemCodesSinStock.push({ code, nombre: inv.itemName });
        return false;
      }
      return tieneBatch;
    });

    if (itemCodesSinStock.length > 0) {
      logger.info(`Sync lotes: omitiendo ${itemCodesSinStock.length} ítems con manage_batch_numbers=true pero stock_almp=0: ${itemCodesSinStock.map(i => i.code).join(', ')}`);
    }

    const { lotes: lotesMap, itemsFallidos: lotesFallidos } = itemCodesConLotes.length > 0
      ? await sapService.getLotesMateriaPrima(itemCodesConLotes, stocks)
      : { lotes: {}, itemsFallidos: [] };
    let lotesSincronizados = 0;

    // Limpiar TODOS los lotes de los ítems que se van a sincronizar antes de insertar.
    // Esto garantiza que la tabla refleje exactamente lo que SAP reporta —
    // sin lotes de otras bodegas (PRODPROC, ALFABRIC) ni lotes agotados.
    if (Object.keys(lotesMap).length > 0) {
      const itemsConLotesNuevos = Object.keys(lotesMap);
      await client.query(
        `DELETE FROM sap_lotes_mp
         WHERE item_code = ANY($1)`,
        [itemsConLotesNuevos]
      );
    }

    for (const [itemCode, lotes] of Object.entries(lotesMap)) {
      for (const lote of lotes) {
        await client.query(
          `INSERT INTO sap_lotes_mp
             (item_code, item_name, batch, status, admission_date, manufacturing_date, expiration_date, cantidad_disponible, ultimo_sync)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (item_code, batch) DO UPDATE SET
             status              = EXCLUDED.status,
             admission_date      = EXCLUDED.admission_date,
             manufacturing_date  = EXCLUDED.manufacturing_date,
             expiration_date     = EXCLUDED.expiration_date,
             cantidad_disponible = EXCLUDED.cantidad_disponible,
             ultimo_sync         = NOW()`,
          [
            itemCode,
            stocks[itemCode]?.itemName || null,
            lote.batch,
            lote.status,
            lote.admissionDate || null,
            lote.manufacturingDate || null,
            lote.expirationDate || null,
            // Stock real de SAP tal cual — las reservas locales (pesaje_lotes_consumo)
            // ya NO se restan aquí; quedan solo como dato de consulta.
            lote.cantidad_disponible || 0,
          ]
        );
        lotesSincronizados++;
      }
    }

    // 3. Actualizar dato maestro de artículos PT — sincronizarInventarioMP es la
    // ÚNICA función que escribe sap_articulos (sesión 2026-08-20, sección 3.8):
    // antes también lo hacía sincronizarBOM, con un fetch de SAP independiente en
    // el mismo ciclo de cron (server.js corre BOM y luego Inventario) — dos
    // escrituras a la misma fila, orden de ejecución decidía cuál ganaba. Se
    // consolidan aquí también tamanio/forma/peso_masa_dividida/dias_vencimiento
    // (que solo escribía BOM) y la desactivación de artículos que ya no están en
    // SAP (que también vivía en BOM).
    let articulosActualizados = 0;
    try {
      articulosActualizados = await actualizarArticulosPT(client, itemCodesFiltroPT);
    } catch (ptErr) {
      // No crítico — el inventario MP ya sincronizó correctamente
      logger.warn(`Inventario MP: fallo al actualizar sap_articulos (no crítico): ${ptErr.message}`);
    }

    await client.query('COMMIT');
    logger.info(`Inventario MP sincronizado: ${sincronizados} ítems, ${lotesSincronizados} lotes${lotesFallidos.length > 0 ? `. Fallidos: ${lotesFallidos.join(', ')}` : ''}`);

    return res.json({
      success: true,
      message: lotesFallidos.length > 0
        ? `Inventario sincronizado con advertencias: ${sincronizados} materias primas, ${lotesSincronizados} lotes. No sincronizados: ${lotesFallidos.join(', ')}`
        : `Inventario sincronizado: ${sincronizados} materias primas, ${lotesSincronizados} lotes`,
      data: { sincronizados, lotes_sincronizados: lotesSincronizados, articulos_pt_actualizados: articulosActualizados, items_fallidos: lotesFallidos },
    });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ya cerrada */ }
    logger.error('Error sincronizando inventario MP:', sanitizeForLog(error));
    return next(error);
  } finally {
    client.release();
  }
};

const sincronizarLotesItem = async (req, res, next) => {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const lockResult = await client.query(
      `SELECT pg_try_advisory_xact_lock($1) AS adquirido`,
      [LOCK_KEY_INVENTARIO_LOTES]
    );
    if (!lockResult.rows[0].adquirido) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: 'Ya hay una sincronización de inventario/lotes en curso. Intenta nuevamente en unos minutos.',
      });
    }
    logger.info(`Advisory lock adquirido para sincronización puntual de lotes (key=${LOCK_KEY_INVENTARIO_LOTES})`);

    const itemsParam = req.body?.items;
    if (!itemsParam) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Debe especificar uno o más item_code (ej: { "items": "MP0029,MP0080" })',
      });
    }

    const itemCodesSolicitados = (Array.isArray(itemsParam) ? itemsParam : itemsParam.split(','))
      .map(c => String(c).trim().toUpperCase())
      .filter(c => c.length > 0);

    if (itemCodesSolicitados.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'No se encontraron códigos válidos en el parámetro items',
      });
    }

    const validosResult = await client.query(
      `SELECT DISTINCT item_code_comp AS item_code
       FROM sap_bom_componentes
       WHERE item_code_comp = ANY($1)
       UNION
       SELECT DISTINCT ingrediente_sap_code AS item_code
       FROM ingredientes_masa
       WHERE ingrediente_sap_code = ANY($1)`,
      [itemCodesSolicitados]
    );
    const itemCodesValidos = validosResult.rows.map(r => r.item_code);
    const itemCodesInvalidos = itemCodesSolicitados.filter(c => !itemCodesValidos.includes(c));

    if (itemCodesValidos.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Ninguno de los códigos especificados existe en BOM o ingredientes de masas',
        data: { itemCodesInvalidos },
      });
    }

    const stocks = await sapService.getStockMateriaPrima(itemCodesValidos);

    const itemCodesConBatch = itemCodesValidos.filter(code => {
      const inv = stocks[code];
      return inv && inv.manageBatchNumbers === true;
    });
    const itemCodesSinBatch = itemCodesValidos.filter(code => !itemCodesConBatch.includes(code));
    // Ítems sin lote (ej: agua) NO son un error — solo no tienen la parte de
    // lotes que sincronizar. El stock general (más abajo) sí se persiste igual.
    const { lotes: lotesMap, itemsFallidos: lotesFallidos } = itemCodesConBatch.length > 0
      ? await sapService.getLotesMateriaPrima(itemCodesConBatch, stocks)
      : { lotes: {}, itemsFallidos: [] };

    for (const code of itemCodesValidos) {
      const datos = stocks[code];
      if (!datos) continue;
      await client.query(
        `INSERT INTO sap_inventario_mp
           (item_code, item_name, uom, stock_almp, committed_almp, ordered_almp, costo_promedio, manage_batch_numbers, ultimo_sync)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (item_code) DO UPDATE SET
           item_name            = EXCLUDED.item_name,
           uom                  = EXCLUDED.uom,
           stock_almp           = EXCLUDED.stock_almp,
           committed_almp       = EXCLUDED.committed_almp,
           ordered_almp         = EXCLUDED.ordered_almp,
           costo_promedio       = EXCLUDED.costo_promedio,
           manage_batch_numbers = EXCLUDED.manage_batch_numbers,
           ultimo_sync          = NOW()`,
        [code, datos.itemName, datos.uom, datos.stockAlmp,
         datos.committedAlmp, datos.orderedAlmp, datos.costoPromedio,
         datos.manageBatchNumbers ?? false]
      );
    }

    if (Object.keys(lotesMap).length > 0) {
      await client.query(
        `DELETE FROM sap_lotes_mp WHERE item_code = ANY($1)`,
        [Object.keys(lotesMap)]
      );
    }

    let lotesSincronizados = 0;
    const resultadoPorItem = {};

    for (const [itemCode, lotes] of Object.entries(lotesMap)) {
      resultadoPorItem[itemCode] = lotes.length;
      for (const lote of lotes) {
        await client.query(
          `INSERT INTO sap_lotes_mp
             (item_code, item_name, batch, status, admission_date, manufacturing_date, expiration_date, cantidad_disponible, ultimo_sync)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (item_code, batch) DO UPDATE SET
             status              = EXCLUDED.status,
             admission_date      = EXCLUDED.admission_date,
             manufacturing_date  = EXCLUDED.manufacturing_date,
             expiration_date     = EXCLUDED.expiration_date,
             cantidad_disponible = EXCLUDED.cantidad_disponible,
             ultimo_sync         = NOW()`,
          [
            itemCode,
            stocks[itemCode]?.itemName || null,
            lote.batch,
            lote.status,
            lote.admissionDate || null,
            lote.manufacturingDate || null,
            lote.expirationDate || null,
            // Stock real de SAP tal cual — las reservas locales (pesaje_lotes_consumo)
            // ya NO se restan aquí; quedan solo como dato de consulta.
            lote.cantidad_disponible || 0,
          ]
        );
        lotesSincronizados++;
      }
    }

    const itemCodesSinLotesEncontrados = itemCodesConBatch.filter(
      code => !Object.prototype.hasOwnProperty.call(lotesMap, code)
    );

    await client.query('COMMIT');
    logger.info(`Sync lotes puntual: ${itemCodesConBatch.length} ítems solicitados, ${lotesSincronizados} lotes sincronizados${lotesFallidos.length > 0 ? `. Fallidos: ${lotesFallidos.join(', ')}` : ''}`);

    return res.json({
      success: true,
      message: lotesFallidos.length > 0
        ? `Sincronización puntual completada con advertencias. No sincronizados: ${lotesFallidos.join(', ')}`
        : 'Sincronización puntual completada',
      data: {
        itemCodesProcesados: itemCodesConBatch,
        lotesSincronizados,
        detallePorItem: resultadoPorItem,
        itemsFallidos: lotesFallidos,
        itemCodesSinLotesEncontrados,
        itemCodesInvalidos,
        itemCodesSinBatch,
      },
    });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ya cerrada */ }
    logger.error('Error en sincronizarLotesItem:', sanitizeForLog(error));
    return next(error);
  } finally {
    client.release();
  }
};

const getInventarioMP = async (req, res, next) => {
  try {
    const inventario = await db.query(
      `SELECT item_code, item_name, uom, stock_almp, committed_almp,
              ordered_almp, costo_promedio, ultimo_sync
       FROM sap_inventario_mp
       ORDER BY item_name`
    );

    const lotes = await db.query(
      `SELECT item_code, batch, status, admission_date,
              manufacturing_date, expiration_date, cantidad_disponible
       FROM sap_lotes_mp
       ORDER BY item_code, admission_date ASC NULLS LAST`
    );

    // Agrupar lotes por item_code
    const lotesPorItem = {};
    for (const lote of lotes.rows) {
      if (!lotesPorItem[lote.item_code]) lotesPorItem[lote.item_code] = [];
      lotesPorItem[lote.item_code].push(lote);
    }

    const data = inventario.rows.map(item => ({
      ...item,
      lotes: lotesPorItem[item.item_code] || [],
    }));

    return res.json({ success: true, data });
  } catch (error) {
    logger.error('Error obteniendo inventario MP:', error);
    next(error);
  }
};

/**
 * @desc    Re-sincronización puntual desde una masa bloqueada: trae de SAP el dato
 *          maestro (sap_articulos) y la BOM (sap_bom_componentes) SOLO de los ítems
 *          de esa masa y devuelve el resultado de validarAptitudMasa.
 *          Respeta el lock de inventario/lotes (LOCK_KEY_INVENTARIO_LOTES): si hay
 *          una sincronización en curso responde 409.
 * @route   POST /api/sap/resincronizar-masa/:masaId
 * @access  Private (Admin/Supervisor)
 */
const resincronizarMasa = async (req, res, next) => {
  const { masaId } = req.params;
  try {
    const masa = await db.query(`SELECT id FROM masas_produccion WHERE id = $1`, [masaId]);
    if (masa.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Masa no encontrada' });
    }
    const itemsR = await db.query(
      `SELECT DISTINCT UPPER(sap_item_code) AS sap_item_code
       FROM productos_por_masa
       WHERE masa_id = $1 AND sap_item_code IS NOT NULL AND sap_item_code <> ''`,
      [masaId]
    );
    const items = itemsR.rows.map(r => r.sap_item_code);
    if (items.length === 0) {
      return res.status(400).json({ success: false, message: 'La masa no tiene productos con código SAP para sincronizar.' });
    }

    // 1. Dato maestro puntual, bajo el mismo advisory lock que sincronizarInventarioMP
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      const lockResult = await client.query(`SELECT pg_try_advisory_xact_lock($1) AS adquirido`, [LOCK_KEY_INVENTARIO_LOTES]);
      if (!lockResult.rows[0].adquirido) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Ya hay una sincronización de inventario/lotes en curso. Intente nuevamente en unos minutos.',
        });
      }
      await actualizarArticulosPT(client, items);
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ya cerrada */ }
      throw err;
    } finally {
      client.release();
    }

    // 2. BOM puntual (espejo: puede eliminar la BOM si SAP ya no la tiene)
    const bom = await sincronizarBOMCore(items);

    // 3. Resultado de las reglas R1-R4 con los datos recién sincronizados
    const aptitud = await validarAptitudMasa(masaId, db);
    logger.info(`Resincronización puntual masa ${masaId} (${items.join(', ')}): apta=${aptitud.apta}`);

    return res.json({
      success: true,
      message: aptitud.apta
        ? 'Sincronizado desde SAP: la masa ya cumple los requisitos para producir.'
        : 'Sincronizado desde SAP: la masa sigue bloqueada, revise los productos señalados.',
      data: { ...aptitud, items_sincronizados: items, bom: bom.data },
    });
  } catch (error) {
    logger.error(`Error en resincronización puntual de la masa ${masaId}:`, sanitizeForLog(error));
    return res.status(500).json({
      success: false,
      message: 'La sincronización desde SAP falló; revise el registro de sincronización.',
      error: error.message,
    });
  }
};

module.exports = {
  sincronizarSAP,
  sincronizarDemo,
  sincronizarDesdeOV,
  sincronizarTiposMasa,
  sincronizarBOM,
  resincronizarMasa,
  getOrdenes,
  getOrdenesVenta,
  verificarStock,
  getHistorialSync,
  testConexionSAP,
  sincronizarInventarioMP,
  sincronizarLotesItem,
  getInventarioMP,
};
