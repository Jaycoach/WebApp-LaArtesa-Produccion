// frontend/src/services/masasService.ts

import { apiService } from './api';
import { API_CONFIG } from '../config/api.config';
import {
  MasaProduccionResumen,
  MasaProduccionDetalle,
  ProductoMasa,
  IngredienteMasa,
  SincronizacionSAPResponse,
  SincronizacionBOMResponse,
  SincronizacionInventarioMPResponse,
  SincronizacionLotesItemResponse,
} from '../types/api';

/**
 * Servicio para operaciones con masas de producción
 */
export const masasService = {
  /**
   * Sincronizar órdenes desde SAP
   */
  sincronizarSAP: async (fecha?: string, forzar?: boolean): Promise<SincronizacionSAPResponse> => {
    const response = await apiService.post<SincronizacionSAPResponse>(
      API_CONFIG.ENDPOINTS.SAP.SINCRONIZAR,
      { fecha, forzar }
    );
    return response.data!;
  },

  /**
   * Sincronizar Listas de Materiales (BOM) desde SAP
   */
  sincronizarBOM: async (items?: string): Promise<SincronizacionBOMResponse> => {
    const response = await apiService.post<SincronizacionBOMResponse>(
      API_CONFIG.ENDPOINTS.SAP.SINCRONIZAR_BOM,
      items ? { items } : undefined
    );
    return response.data!;
  },
  /**
   * Sincronizar Inventario y Lotes. Sin `items`: completo (todas las materias
   * primas del BOM + dato maestro de los ~204 productos terminados). Con
   * `items`: acota el dato maestro de productos terminados (sap_articulos) a
   * esos códigos puntuales — stock/lotes de materia prima siguen corriendo
   * completos igual (sesión 2026-08-21).
   */
  sincronizarInventarioMP: async (items?: string): Promise<SincronizacionInventarioMPResponse> => {
    const response = await apiService.post<SincronizacionInventarioMPResponse>(
      API_CONFIG.ENDPOINTS.SAP.SINCRONIZAR_INVENTARIO_MP,
      items ? { items } : undefined
    );
    return response.data!;
  },
  /**
   * Sincronizar lotes de ítems puntuales (códigos separados por coma)
   */
  sincronizarLotesItem: async (items: string): Promise<SincronizacionLotesItemResponse> => {
    const response = await apiService.post<SincronizacionLotesItemResponse>(
      API_CONFIG.ENDPOINTS.SAP.SINCRONIZAR_LOTES_ITEM,
      { items }
    );
    return response.data!;
  },

  /**
   * Obtener lista de masas por fecha
   */
  getMasasByFecha: async (fecha: string, fase?: string): Promise<MasaProduccionResumen[]> => {
    const response = await apiService.get<MasaProduccionResumen[]>(
      `${API_CONFIG.ENDPOINTS.MASAS.LIST}?fecha=${fecha}${fase ? `&fase=${fase}` : ''}`
    );
    return response.data!;
  },

  /**
   * Obtener detalle de una masa
   */
  getMasaById: async (masaId: number): Promise<MasaProduccionDetalle> => {
    const response = await apiService.get<MasaProduccionDetalle>(
      API_CONFIG.ENDPOINTS.MASAS.DETAIL(masaId)
    );
    return response.data!;
  },

  /**
   * Obtener composición de ingredientes de una masa
   */
  getComposicion: async (masaId: number): Promise<IngredienteMasa[]> => {
    const response = await apiService.get<IngredienteMasa[]>(
      API_CONFIG.ENDPOINTS.MASAS.COMPOSICION(masaId)
    );
    return response.data!;
  },

  /**
   * Obtener productos de una masa
   */
  getProductos: async (masaId: number): Promise<ProductoMasa[]> => {
    const response = await apiService.get<ProductoMasa[]>(
      API_CONFIG.ENDPOINTS.MASAS.PRODUCTOS(masaId)
    );
    return response.data!;
  },

  /**
   * Actualizar unidades programadas de un producto
   */
  updateUnidadesProgramadas: async (
    masaId: number,
    productoId: number,
    delta_paquetes: number,
    motivo?: string
  ): Promise<ProductoMasa> => {
    const response = await apiService.patch<ProductoMasa>(
      API_CONFIG.ENDPOINTS.MASAS.UPDATE_PRODUCTO(masaId, productoId),
      { delta_paquetes, motivo }
    );
    return response.data!;
  },

  /**
   * Aprobar una masa (ADMIN/SUPERVISOR)
   */
  aprobarMasa: async (masaId: number, fecha_vencimiento_sugerida?: string, prioridad?: boolean, hora_entrega?: string): Promise<any> => {
    const body: Record<string, any> = {};
    if (fecha_vencimiento_sugerida) body.fecha_vencimiento_sugerida = fecha_vencimiento_sugerida;
    if (prioridad !== undefined) body.prioridad = prioridad;
    if (hora_entrega) body.hora_entrega = hora_entrega;
    const response = await apiService.patch<any>(
      `/masas/${masaId}/aprobar`,
      body
    );
    return response.data!;
  },
  /**
   * Aprobar múltiples masas de una vez (una sola llamada, un solo correo resumen)
   */
  aprobarMasaBulk: async (ids: number[], fecha_vencimiento_sugerida?: string, prioridad?: boolean, hora_entrega?: string): Promise<{ aprobadas: number; fallidas: { id: number; error: string }[] }> => {
    const body: Record<string, any> = { ids };
    if (fecha_vencimiento_sugerida) body.fecha_vencimiento_sugerida = fecha_vencimiento_sugerida;
    if (prioridad !== undefined) body.prioridad = prioridad;
    if (hora_entrega) body.hora_entrega = hora_entrega;
    const response = await apiService.patch<any>(
      `/masas/aprobar-bulk`,
      body
    );
    // Este endpoint no sigue el envelope estándar {success, data: {...}} —
    // el backend (masas.controller.js: aprobarMasaBulk) devuelve
    // {success, aprobadas, fallidas} al nivel superior. apiService.patch ya
    // entrega el body completo del response (ver api.ts:197-198, `return
    // response.data` sobre la respuesta de axios) — response.data aquí
    // buscaría una propiedad que no existe y devolvía undefined, por lo que
    // el modal de resultado (ListaMasas.tsx) nunca se renderizaba ni para
    // éxitos ni para fallos (bug real encontrado en UAT Ronda 2, sesión
    // 2026-08-21). Se devuelve response directamente.
    return response as unknown as { aprobadas: number; fallidas: { id: number; error: string }[] };
  },

  /**
   * Re-sincronizar desde SAP el dato maestro y la BOM de los productos de una masa
   * y devolver el resultado de las reglas de aptitud (ADMIN/SUPERVISOR)
   */
  resincronizarMasa: async (masaId: number): Promise<{ apta: boolean; bloqueantes: any[] }> => {
    const response = await apiService.post<any>(`/sap/resincronizar-masa/${masaId}`, {});
    return response.data!;
  },

  /**
   * Marcar una masa como pendiente (ADMIN/SUPERVISOR)
   */
  marcarPendiente: async (masaId: number, motivo?: string): Promise<any> => {
    const response = await apiService.patch<any>(`/masas/${masaId}/pendiente`, { motivo });
    return response.data!;
  },

  getInfoCancelacion: async (masaId: number): Promise<any> => {
    const response = await apiService.get<any>(`/masas/${masaId}/cancelacion-info`);
    return response.data!;
  },

  cancelarMasa: async (
    masaId: number,
    motivo: string,
    confirmarParcial?: boolean,
    lineasSeleccionadas?: { sap_doc_entry: number; sap_line_num: number }[]
  ): Promise<any> => {
    const response = await apiService.patch<any>(`/masas/${masaId}/cancelar`, {
      motivo,
      ...(confirmarParcial ? { confirmar_parcial: true } : {}),
      ...(lineasSeleccionadas ? { lineas_seleccionadas: lineasSeleccionadas } : {}),
    });
    return response.data!;
  },
};

export default masasService;