// ─── Configuración Comercial — Módulo Ravioles (CAMREVOC) ─────────────────────
// Fuente de verdad de servidor para precios, crédito, fechas y datos de pago.
// El navegador solo lee estos valores para vista previa; nunca se aceptan
// importes enviados desde el cliente al registrar un pedido.

export const CAMPANIA_RAVIOLES_ACTUAL = "2026-12" as const;

export const PRODUCTO_RAVIOLES = {
  marca: "La Superiora",
  presentacion: "2 planchas de 48 unidades por caja",
  sabores: ["Pollo", "Verdura"] as const,
} as const;

/** Precio de venta al público por caja (ARS enteros). */
export const PRECIO_CAJA_RAVIOLES = 7_000;

/** Crédito a favor del animador por cada caja vendida (ARS enteros). */
export const CREDITO_CAJA_RAVIOLES = 3_500;

/** Tope operativo por sabor en un mismo pedido (coincide con CHECK SQL). */
export const MAX_CAJAS_POR_SABOR = 200;

/** Cierre de pedidos: 14/12/2026 23:59:59 hora Argentina (UTC-3). */
export const CIERRE_PEDIDOS_RAVIOLES_ISO = "2026-12-14T23:59:59-03:00";
export const CIERRE_PEDIDOS_RAVIOLES_LABEL = "14/12/2026";

/** Fecha oficial de entrega y retiro por animador. */
export const ENTREGA_RAVIOLES_ISO = "2026-12-19";
export const ENTREGA_RAVIOLES_LABEL = "19/12/2026";

/** Datos de pago para transferencias de la venta de ravioles. */
export const DATOS_PAGO_RAVIOLES = {
  alias: "ppaydesol",
  cvu: "0000076500000020145385",
  plataforma: "Personal Pay",
  titular: "Cornejo Sol",
} as const;

export const ETAPAS_RAVIOLES = [
  "1ra Etapa",
  "2da Etapa",
  "3ra Etapa",
  "4ta Etapa",
  "5ta Etapa",
  "6ta Etapa",
  "7ma Etapa",
] as const;

export type EtapaRavioles = (typeof ETAPAS_RAVIOLES)[number];

export function esEtapaRaviolesValida(etapa: string): etapa is EtapaRavioles {
  return (ETAPAS_RAVIOLES as readonly string[]).includes(etapa);
}

export function formatPrecioRavioles(monto: number): string {
  return new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Math.trunc(Number(monto) || 0));
}

export function getRaviolesEffectiveNowMs(): number {
  const testOffset = (globalThis as Record<string, unknown>).__RAVIOLES_TEST_CLOCK_OFFSET_MS__;
  if (typeof testOffset === "number" && Number.isFinite(testOffset)) {
    return Date.now() + testOffset;
  }
  return Date.now();
}

export function estaCerradaVentaRavioles(nowMs: number = getRaviolesEffectiveNowMs()): boolean {
  const cierreMs = Date.parse(CIERRE_PEDIDOS_RAVIOLES_ISO);
  return nowMs > cierreMs;
}
