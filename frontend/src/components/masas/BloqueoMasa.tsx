// frontend/src/components/masas/BloqueoMasa.tsx
//
// Bloqueo de producción por integridad SAP → Orbit (reglas R1-R4 del backend,
// services/aptitud.service.js): badges por motivo, banner con la acción a seguir
// y el botón "Sincronizar desde SAP" que refresca dato maestro y BOM de la masa.

import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { masasService } from '../../services/masasService';
import { MASAS_QUERY_KEYS } from '../../hooks/useMasas';
import { AptitudMasa, BloqueanteProducto, MotivoBloqueo } from '../../types/api';

// Etiquetas para mostrar qué campo falta en SAP — deben coincidir con los nombres que
// devuelve detectarCamposIncompletos (sap.service.js) y CAMPOS_MAESTRO_LABELS del backend.
export const CAMPOS_MAESTRO_LABELS: Record<string, string> = {
  tamanio: 'tamaño',
  forma: 'forma',
  peso_masa_dividida: 'peso de masa dividida',
  multiplo_divisor: 'múltiplo divisor',
  sales_qty_per_pack: 'unidades por paquete',
  dias_vencimiento: 'días de vencimiento',
};

const MOTIVO_BADGE: Record<MotivoBloqueo, { texto: string; clase: string }> = {
  NO_EXISTE_O_INACTIVO: { texto: 'No existe o inactivo en SAP', clase: 'bg-red-100 text-red-800 border-red-300' },
  DATO_MAESTRO_INCOMPLETO: { texto: 'Dato maestro incompleto', clase: 'bg-amber-100 text-amber-800 border-amber-300' },
  SIN_BOM: { texto: 'Sin lista de materiales', clase: 'bg-red-100 text-red-800 border-red-300' },
  BOM_SIN_PESO: { texto: 'Lista sin peso', clase: 'bg-red-100 text-red-800 border-red-300' },
};

export const MotivoBadges: React.FC<{ bloqueante: BloqueanteProducto }> = ({ bloqueante }) => (
  <span className="inline-flex flex-wrap gap-1 align-middle">
    {bloqueante.motivos.map((m) => (
      <span key={m} className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${MOTIVO_BADGE[m]?.clase ?? ''}`}>
        {MOTIVO_BADGE[m]?.texto ?? m}
        {m === 'DATO_MAESTRO_INCOMPLETO' && bloqueante.campos_incompletos.length > 0
          ? `: ${bloqueante.campos_incompletos.map((c) => CAMPOS_MAESTRO_LABELS[c] || c).join(', ')}`
          : ''}
      </span>
    ))}
  </span>
);

interface BloqueoMasaBannerProps {
  masaId: number;
  aptitud?: AptitudMasa | null;
  /** Solo admin/supervisor pueden sincronizar */
  puedeSincronizar: boolean;
}

export const BloqueoMasaBanner: React.FC<BloqueoMasaBannerProps> = ({ masaId, aptitud, puedeSincronizar }) => {
  const queryClient = useQueryClient();
  const [cargando, setCargando] = useState(false);
  const [resultado, setResultado] = useState<{ ok: boolean; texto: string } | null>(null);

  if (!aptitud || aptitud.apta) return null;

  const sincronizar = async () => {
    setCargando(true);
    setResultado(null);
    try {
      const r = await masasService.resincronizarMasa(masaId);
      setResultado({ ok: !!r.apta, texto: r.apta ? 'Sincronizado: la masa ya se puede aprobar.' : 'Sincronizado: la masa sigue bloqueada.' });
      await queryClient.invalidateQueries({ queryKey: MASAS_QUERY_KEYS.all });
    } catch (e: any) {
      setResultado({ ok: false, texto: e?.message || 'No se pudo sincronizar desde SAP.' });
    } finally {
      setCargando(false);
    }
  };

  return (
    <div className="mt-2 mb-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm" onClick={(e) => e.stopPropagation()}>
      <p className="font-semibold text-red-800">
        Esta masa no se puede aprobar ni producir: {aptitud.bloqueantes.length === 1 ? 'hay 1 producto' : `hay ${aptitud.bloqueantes.length} productos`} con datos pendientes en SAP.
      </p>
      <ul className="mt-2 space-y-2">
        {aptitud.bloqueantes.map((b) => (
          <li key={b.producto_masa_id} className="text-xs text-red-900">
            <span className="font-semibold">{b.producto_nombre}</span>{' '}
            <span className="text-red-700">[{b.sap_item_code ?? 'sin código'}]</span>{' '}
            <MotivoBadges bloqueante={b} />
            <p className="mt-0.5 text-red-800">{b.accion}</p>
          </li>
        ))}
      </ul>
      {puedeSincronizar && (
        <div className="mt-3 flex items-center gap-3">
          <button
            onClick={sincronizar}
            disabled={cargando}
            className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium rounded disabled:opacity-50"
          >
            {cargando ? 'Sincronizando…' : 'Sincronizar desde SAP'}
          </button>
          {resultado && (
            <span className={`text-xs ${resultado.ok ? 'text-green-700' : 'text-red-700'}`}>{resultado.texto}</span>
          )}
        </div>
      )}
    </div>
  );
};
