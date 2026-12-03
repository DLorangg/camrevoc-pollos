"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  UserMinus,
  CheckCircle2,
  Clock,
  Loader2,
  AlertCircle,
  CreditCard,
} from "lucide-react";
import type { InscriptoConPagos } from "@/types/campamento";
import { confirmarDevolucionEtapa } from "@/app/campamento/actions/coordinacion-pagos";
import { formatPrecio } from "@/config/campamento";
import VerComprobanteButton from "@/components/campamento/VerComprobanteButton";

interface BajasDevolucionesSectionProps {
  inscriptosBaja: InscriptoConPagos[];
  etapaNum: string;
}

const fmtFecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

export default function BajasDevolucionesSection({
  inscriptosBaja,
  etapaNum,
}: BajasDevolucionesSectionProps) {
  const router = useRouter();
  const [confirmandoId, setConfirmandoId] = useState<string | null>(null);
  const [observacion, setObservacion] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleConfirmarDevolucion = (devolucionId: string) => {
    setErrorMsg(null);
    startTransition(async () => {
      const res = await confirmarDevolucionEtapa(devolucionId, etapaNum, {
        observaciones: observacion.trim() || null,
      });

      if (res.ok) {
        setConfirmandoId(null);
        setObservacion("");
        router.refresh();
      } else {
        setErrorMsg(res.error || "No se pudo confirmar la devolución.");
      }
    });
  };

  if (inscriptosBaja.length === 0) {
    return (
      <section className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-slate-500 shadow-2xs">
        <UserMinus className="mx-auto h-8 w-8 text-slate-300" />
        <p className="mt-2 text-sm font-bold text-slate-700">
          No hay participantes dados de baja en esta etapa
        </p>
        <p className="mt-1 text-xs text-slate-400">
          Cuando des de baja a un participante desde el padrón activo, su registro y eventuales
          devoluciones aparecerán aquí.
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-2xl border border-rose-300 bg-rose-50 p-3.5 text-xs font-semibold text-rose-800"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {inscriptosBaja.map((item) => {
        const dev = item.devolucion;
        const esPendiente = dev?.estado === "PENDIENTE";
        const esRealizada = dev?.estado === "REALIZADA";
        const abriendoConfirmacion = dev && confirmandoId === dev.id;

        return (
          <article
            key={item.id}
            className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-4"
          >
            {/* Cabecera del participante dado de baja */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-black text-slate-900">
                    {item.apellido}, {item.nombre}
                  </h3>
                  <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                    BAJA ADMINISTRATIVA
                  </span>
                  {esPendiente && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 border border-amber-300 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                      <Clock className="h-3 w-3" />
                      Devolución pendiente · {formatPrecio(dev.monto)}
                    </span>
                  )}
                  {esRealizada && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 border border-emerald-300 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900">
                      <CheckCircle2 className="h-3 w-3" />
                      Devolución realizada · {formatPrecio(dev.monto)}
                    </span>
                  )}
                  {!dev && (
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-500">
                      Sin pagos ni devoluciones
                    </span>
                  )}
                </div>

                <p className="text-xs text-slate-500">
                  DNI: <span className="font-mono font-semibold text-slate-700">{item.dni}</span> ·{" "}
                  Rol: <span className="font-semibold text-slate-700">{item.rol}</span>
                  {item.baja_at && (
                    <>
                      {" "}
                      · Baja registrada el{" "}
                      <strong className="text-slate-700">
                        {fmtFecha.format(new Date(item.baja_at))}
                      </strong>
                    </>
                  )}
                  {item.baja_por && (
                    <>
                      {" "}
                      por <strong className="text-slate-700">{item.baja_por}</strong>
                    </>
                  )}
                </p>

                {item.baja_motivo && (
                  <p className="text-xs text-slate-600 italic">
                    Motivo: &ldquo;{item.baja_motivo}&rdquo;
                  </p>
                )}
              </div>

              {/* Botón de confirmación de devolución pendiente */}
              {esPendiente && dev && !abriendoConfirmacion && (
                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setObservacion("");
                    setConfirmandoId(dev.id);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-amber-700 transition-colors cursor-pointer shrink-0"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  Marcar devolución como realizada
                </button>
              )}
            </div>

            {/* Formulario inline de confirmación de devolución */}
            {esPendiente && dev && abriendoConfirmacion && (
              <div className="rounded-2xl border border-amber-300 bg-amber-50/80 p-4 space-y-3">
                <p className="text-xs font-bold text-amber-950">
                  Confirmar entrega de devolución por {formatPrecio(dev.monto)} (
                  {dev.medio_devolucion}) a {item.apellido}, {item.nombre}
                </p>
                <p className="text-[11px] text-amber-900">
                  Esta acción registra la fecha, hora y tu usuario de coordinación. El pago original
                  y sus comprobantes permanecerán intactos. Una vez confirmada, no podrá registrarse
                  nuevamente.
                </p>
                <div>
                  <label className="mb-1 block text-[11px] font-bold text-amber-950">
                    Nota de entrega (opcional, ej: entregado en efectivo a la mamá)
                  </label>
                  <input
                    type="text"
                    value={observacion}
                    onChange={(e) => setObservacion(e.target.value)}
                    disabled={isPending}
                    placeholder="Ej: Entregado en efectivo en mano."
                    className="w-full rounded-xl border border-amber-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-amber-600 focus:outline-none"
                  />
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmandoId(null);
                      setObservacion("");
                    }}
                    disabled={isPending}
                    className="rounded-xl border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={() => handleConfirmarDevolucion(dev.id)}
                    disabled={isPending}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-800 cursor-pointer disabled:opacity-50"
                  >
                    {isPending ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Confirmando…
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Confirmar devolución realizada
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}

            {/* Detalle de devolución realizada */}
            {esRealizada && dev && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-950 space-y-1">
                <p className="font-bold">
                  Devolución efectuada: {formatPrecio(dev.monto)} ({dev.medio_devolucion})
                </p>
                <p className="text-[11px] text-emerald-800">
                  Confirmada el{" "}
                  <strong>
                    {dev.confirmado_at ? fmtFecha.format(new Date(dev.confirmado_at)) : "-"}
                  </strong>{" "}
                  por <strong>{dev.confirmado_por || "-"}</strong>.
                </p>
                {dev.observaciones && (
                  <p className="text-[11px] text-emerald-900 italic">
                    Notas: {dev.observaciones}
                  </p>
                )}
              </div>
            )}

            {/* Historial de pagos y comprobantes preservados */}
            {item.pagos.length > 0 && (
              <div className="space-y-2 border-t border-slate-100 pt-3">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <CreditCard className="h-3.5 w-3.5" />
                  Pagos históricos preservados ({item.pagos.length})
                </p>
                <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/50">
                  {item.pagos.map((pago) => (
                    <div
                      key={pago.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-900">
                          {formatPrecio(Number(pago.monto) || 0)}
                        </span>
                        <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                          {pago.estado || "APROBADO"}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {pago.es_efectivo ? "Efectivo" : "Transferencia"} ·{" "}
                          {fmtFecha.format(new Date(pago.created_at))}
                        </span>
                      </div>
                      {pago.comprobante_url && (
                        <VerComprobanteButton
                          pagoId={pago.id}
                          rol="coordinador"
                          label="Ver comprobante"
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline"
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
