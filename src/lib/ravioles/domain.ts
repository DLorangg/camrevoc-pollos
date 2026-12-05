import {
  CREDITO_CAJA_RAVIOLES,
  MAX_CAJAS_POR_SABOR,
  PRECIO_CAJA_RAVIOLES,
} from "@/config/ravioles";
import type {
  FiltrosPedidosRavioles,
  MetricasRaviolesAdmin,
  RaviolesPedidoAdmin,
  RaviolesPedidoRow,
  RaviolesResumenCalculado,
  RetiroAgrupadoAnimador,
} from "@/types/ravioles";

const DNI_REGEX = /^[0-9]{7,9}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Campos monetarios prohibidos en payloads provenientes del navegador.
 * El precio de venta ($7.000) y el crédito por caja ($3.500) son exclusivamente
 * definidos por la configuración comercial del servidor y la tabla `ravioles_campanias`.
 */
const CAMPOS_MONETARIOS_PROHIBIDOS = new Set([
  "preciocaja",
  "precio_caja",
  "precio",
  "preciounitario",
  "precio_unitario",
  "creditocaja",
  "credito_caja",
  "credito",
  "creditototal",
  "credito_total",
  "importetotal",
  "importe_total",
  "importe",
  "monto",
  "montototal",
  "monto_total",
  "total",
  "ganancia",
  "saldo",
]);

export function normalizarDniRavioles(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || UUID_REGEX.test(trimmed)) return null;
  if (!/^[0-9.\-\s]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (!DNI_REGEX.test(digits)) return null;
  return digits;
}

export function esUuidValidoRavioles(raw: unknown): raw is string {
  return typeof raw === "string" && UUID_REGEX.test(raw.trim());
}

/**
 * Detecta si un objeto enviado por el cliente incluye cualquier intento de
 * inyectar o manipular precios, importes o créditos.
 */
export function detectarCamposMonetariosManipulados(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (CAMPOS_MONETARIOS_PROHIBIDOS.has(normalized)) {
      return key;
    }
  }
  return null;
}

export function validarCantidadesRavioles(
  cajasPolloRaw: unknown,
  cajasVerduraRaw: unknown,
):
  | { ok: true; cajasPollo: number; cajasVerdura: number; totalCajas: number }
  | { ok: false; error: string } {
  if (typeof cajasPolloRaw === "boolean" || typeof cajasVerduraRaw === "boolean") {
    return { ok: false, error: "Las cantidades de cajas deben ser números enteros válidos." };
  }

  const cajasPollo = typeof cajasPolloRaw === "number" ? cajasPolloRaw : Number(cajasPolloRaw);
  const cajasVerdura =
    typeof cajasVerduraRaw === "number" ? cajasVerduraRaw : Number(cajasVerduraRaw);

  if (
    !Number.isFinite(cajasPollo) ||
    !Number.isInteger(cajasPollo) ||
    !Number.isFinite(cajasVerdura) ||
    !Number.isInteger(cajasVerdura)
  ) {
    return {
      ok: false,
      error: "Las cantidades de cajas deben ser números enteros (sin decimales).",
    };
  }

  if (cajasPollo < 0 || cajasVerdura < 0) {
    return {
      ok: false,
      error: "Las cantidades de cajas no pueden ser negativas.",
    };
  }

  if (cajasPollo > MAX_CAJAS_POR_SABOR || cajasVerdura > MAX_CAJAS_POR_SABOR) {
    return {
      ok: false,
      error: `El máximo permitido por sabor en un pedido es de ${MAX_CAJAS_POR_SABOR} cajas.`,
    };
  }

  const totalCajas = cajasPollo + cajasVerdura;
  if (totalCajas < 1) {
    return {
      ok: false,
      error: "Debés pedir al menos 1 caja (de pollo, de verdura o combinadas).",
    };
  }

  return { ok: true, cajasPollo, cajasVerdura, totalCajas };
}

/**
 * Calcula totales comerciales a partir de las cantidades y tarifas vigentes del servidor.
 */
export function calcularResumenPedidoRavioles(
  cajasPollo: number,
  cajasVerdura: number,
  precioCaja: number = PRECIO_CAJA_RAVIOLES,
  creditoCaja: number = CREDITO_CAJA_RAVIOLES,
): RaviolesResumenCalculado {
  const pollo = Math.max(0, Math.trunc(cajasPollo));
  const verdura = Math.max(0, Math.trunc(cajasVerdura));
  const totalCajas = pollo + verdura;
  return {
    cajasPollo: pollo,
    cajasVerdura: verdura,
    totalCajas,
    precioCaja,
    creditoCaja,
    importeTotal: totalCajas * precioCaja,
    creditoTotal: totalCajas * creditoCaja,
  };
}

export function normalizarTextoBusqueda(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function calcularMetricasRavioles(
  pedidos: ReadonlyArray<
    Pick<
      RaviolesPedidoRow,
      | "estado_pago"
      | "estado_retiro"
      | "identidad_estado"
      | "cajas_pollo"
      | "cajas_verdura"
      | "importe_total"
      | "credito_total"
    >
  >,
): MetricasRaviolesAdmin {
  const m: MetricasRaviolesAdmin = {
    totalPedidos: pedidos.length,
    pedidosPendientesRevision: 0,
    pedidosAprobados: 0,
    pedidosRechazados: 0,
    pedidosRevertidos: 0,
    pedidosSinIdentidad: 0,
    cajasPolloVendidas: 0,
    cajasVerduraVendidas: 0,
    totalCajasVendidas: 0,
    cajasPolloAprobadas: 0,
    cajasVerduraAprobadas: 0,
    totalCajasAprobadas: 0,
    recaudacionEsperada: 0,
    recaudacionAprobada: 0,
    creditosGenerados: 0,
    creditosPendientes: 0,
    cajasRetiradasPollo: 0,
    cajasRetiradasVerdura: 0,
    totalCajasRetiradas: 0,
    pedidosAprobadosPendientesRetiro: 0,
  };

  for (const p of pedidos) {
    const pollo = Math.trunc(Number(p.cajas_pollo) || 0);
    const verdura = Math.trunc(Number(p.cajas_verdura) || 0);
    const importe = Math.trunc(Number(p.importe_total) || 0);
    const credito = Math.trunc(Number(p.credito_total) || 0);

    if (p.estado_pago === "PENDIENTE") {
      m.pedidosPendientesRevision++;
      if (p.identidad_estado === "NO_ENCONTRADA") {
        m.pedidosSinIdentidad++;
      }
      m.cajasPolloVendidas += pollo;
      m.cajasVerduraVendidas += verdura;
      m.recaudacionEsperada += importe;
      m.creditosPendientes += credito;
    } else if (p.estado_pago === "APROBADO") {
      m.pedidosAprobados++;
      m.cajasPolloVendidas += pollo;
      m.cajasVerduraVendidas += verdura;
      m.cajasPolloAprobadas += pollo;
      m.cajasVerduraAprobadas += verdura;
      m.recaudacionEsperada += importe;
      m.recaudacionAprobada += importe;
      m.creditosGenerados += credito;

      if (p.estado_retiro === "RETIRADO") {
        m.cajasRetiradasPollo += pollo;
        m.cajasRetiradasVerdura += verdura;
      } else {
        m.pedidosAprobadosPendientesRetiro++;
      }
    } else if (p.estado_pago === "RECHAZADO") {
      m.pedidosRechazados++;
    } else if (p.estado_pago === "REVERTIDO") {
      m.pedidosRevertidos++;
    }
  }

  m.totalCajasVendidas = m.cajasPolloVendidas + m.cajasVerduraVendidas;
  m.totalCajasAprobadas = m.cajasPolloAprobadas + m.cajasVerduraAprobadas;
  m.totalCajasRetiradas = m.cajasRetiradasPollo + m.cajasRetiradasVerdura;

  return m;
}

export function filtrarPedidosRavioles(
  pedidos: ReadonlyArray<RaviolesPedidoAdmin>,
  filtros: Partial<FiltrosPedidosRavioles>,
): RaviolesPedidoAdmin[] {
  const q = normalizarTextoBusqueda(filtros.busqueda || "");
  const qDigits = (filtros.busqueda || "").replace(/\D/g, "");
  const etapaFiltro = (filtros.etapa || "TODAS").trim();
  const estadoPago = filtros.estadoPago || "TODOS";
  const identidadEstado = filtros.identidadEstado || "TODOS";
  const estadoRetiro = filtros.estadoRetiro || "TODOS";

  return pedidos.filter((p) => {
    if (estadoPago !== "TODOS" && p.estado_pago !== estadoPago) return false;
    if (identidadEstado !== "TODOS" && p.identidad_estado !== identidadEstado) return false;
    if (estadoRetiro !== "TODOS" && p.estado_retiro !== estadoRetiro) return false;

    if (etapaFiltro && etapaFiltro !== "TODAS") {
      const etapaPedido = (
        p.persona ? p.persona.etapa_referencia || "" : p.etapa || ""
      ).trim();
      if (etapaFiltro === "SIN_ETAPA") {
        if (etapaPedido.length > 0) return false;
      } else if (normalizarTextoBusqueda(etapaPedido) !== normalizarTextoBusqueda(etapaFiltro)) {
        return false;
      }
    }

    if (q.length > 0) {
      const nombreCompleto = normalizarTextoBusqueda(
        `${p.apellido} ${p.nombre} ${p.persona?.apellido || ""} ${p.persona?.nombre || ""}`,
      );
      const idCorto = p.id.slice(0, 8).toLowerCase();
      const matchTexto = nombreCompleto.includes(q) || idCorto.includes(q);
      const matchDni =
        qDigits.length > 0 &&
        (p.dni.includes(qDigits) || (p.persona?.dni ? p.persona.dni.includes(qDigits) : false));
      if (!matchTexto && !matchDni) return false;
    }

    return true;
  });
}

/**
 * Agrupa pedidos por animador para la vista operativa de entrega del 19/12.
 * Excluye pedidos RECHAZADO y REVERTIDO; separa claramente aprobados (habilitados
 * para retiro) de pendientes de aprobación (bloqueados para retiro).
 */
export function agruparRetirosPorAnimador(
  pedidos: ReadonlyArray<RaviolesPedidoAdmin>,
): RetiroAgrupadoAnimador[] {
  const mapa = new Map<string, RetiroAgrupadoAnimador>();

  for (const p of pedidos) {
    if (p.estado_pago !== "APROBADO" && p.estado_pago !== "PENDIENTE") continue;

    const clave = p.persona_id ? `persona:${p.persona_id}` : `dni:${p.dni}`;
    const existing = mapa.get(clave);
    const apellido = p.persona?.apellido || p.apellido;
    const nombre = p.persona?.nombre || p.nombre;
    const etapa = p.persona ? p.persona.etapa_referencia || null : p.etapa || null;
    const dni = p.persona?.dni || p.dni;

    const grupo: RetiroAgrupadoAnimador = existing || {
      clave,
      personaId: p.persona_id,
      dni,
      apellido,
      nombre,
      etapa,
      cajasPolloAprobadas: 0,
      cajasVerduraAprobadas: 0,
      totalCajasAprobadas: 0,
      cajasRetiradas: 0,
      pedidosAprobados: [],
      pedidosPendientesPago: [],
      todosRetirados: false,
    };

    if (p.estado_pago === "APROBADO") {
      grupo.pedidosAprobados.push(p);
      grupo.cajasPolloAprobadas += p.cajas_pollo;
      grupo.cajasVerduraAprobadas += p.cajas_verdura;
      grupo.totalCajasAprobadas += p.total_cajas;
      if (p.estado_retiro === "RETIRADO") {
        grupo.cajasRetiradas += p.total_cajas;
      }
    } else {
      grupo.pedidosPendientesPago.push(p);
    }

    mapa.set(clave, grupo);
  }

  const lista = Array.from(mapa.values()).map((g) => ({
    ...g,
    todosRetirados:
      g.pedidosAprobados.length > 0 &&
      g.pedidosAprobados.every((p) => p.estado_retiro === "RETIRADO"),
  }));

  lista.sort((a, b) => {
    const cmpAp = a.apellido.localeCompare(b.apellido, "es");
    if (cmpAp !== 0) return cmpAp;
    return a.nombre.localeCompare(b.nombre, "es");
  });

  return lista;
}
