"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { X, AlertTriangle, Loader2, CheckCircle2, UserMinus } from "lucide-react";
import type { InscriptoConPagos, MedioDevolucion } from "@/types/campamento";
import { darDeBajaInscriptoEtapa } from "@/app/campamento/actions/coordinacion-pagos";
import {
  calcularTotalBecaParticipante,
  calcularTotalReembolsableParticipante,
} from "@/lib/campamento/contabilidad";
import { formatPrecio } from "@/config/campamento";

interface DarDeBajaModalProps {
  inscripto: InscriptoConPagos | null;
  etapaNum: string;
  onClose: () => void;
}

export default function DarDeBajaModal({
  inscripto,
  etapaNum,
  onClose,
}: DarDeBajaModalProps) {
  const router = useRouter();
  const [motivo, setMotivo] = useState("");
  const [medioDevolucion, setMedioDevolucion] = useState<MedioDevolucion>("EFECTIVO");
  const [confirmadoCheckbox, setConfirmadoCheckbox] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [exito, setExito] = useState(false);

  if (!inscripto) return null;

  const montoBeca =
    typeof inscripto.montoBecaAprobado === "number"
      ? inscripto.montoBecaAprobado
      : calcularTotalBecaParticipante(inscripto.pagos);
  const montoReembolsable =
    typeof inscripto.montoReembolsable === "number"
      ? inscripto.montoReembolsable
      : calcularTotalReembolsableParticipante(inscripto.pagos);
  const tienePagosReembolsables = montoReembolsable > 0;
  const tieneBecaAplicada = montoBeca > 0;
  const pagosPendientesRevision = inscripto.pagos.filter((p) => p.estado === "PENDIENTE");
  const montoPendienteRevision = pagosPendientesRevision.reduce(
    (sum, p) => sum + (Number(p.monto) || 0),
    0,
  );

  const handleConfirmarBaja = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmadoCheckbox || isPending) return;
    setError(null);

    startTransition(async () => {
      const res = await darDeBajaInscriptoEtapa(inscripto.id, etapaNum, {
        motivo: motivo.trim() || null,
        medioDevolucion,
      });

      if (res.ok) {
        setExito(true);
        router.refresh();
        setTimeout(() => {
          onClose();
        }, 900);
      } else {
        setError(res.error || "No se pudo registrar la baja administrativa.");
      }
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isPending) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dar-de-baja-title"
        className="relative flex max-h-[92vh] w-full max-w-lg flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between border-b border-slate-100 p-5 sm:px-6">
          <div className="space-y-1">
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-rose-800">
              <UserMinus className="h-3 w-3" />
              Baja administrativa
            </span>
            <h2 id="dar-de-baja-title" className="text-lg sm:text-xl font-black text-slate-900">
              {inscripto.apellido}, {inscripto.nombre}
            </h2>
            <p className="text-xs text-slate-500">
              DNI: <span className="font-mono font-bold text-slate-700">{inscripto.dni}</span> ·{" "}
              {inscripto.etapa} ({inscripto.destino})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 transition-colors cursor-pointer disabled:opacity-50"
            aria-label="Cerrar"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleConfirmarBaja} className="overflow-y-auto p-5 sm:px-6 space-y-4">
          {tienePagosReembolsables ? (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 space-y-2 text-xs text-amber-950">
              <div className="flex items-center gap-2 font-extrabold text-amber-900">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
                <span>Este participante tiene dinero propio cobrado registrado</span>
              </div>
              <p className="text-sm font-black text-amber-900">
                Dinero propio reembolsable: {formatPrecio(montoReembolsable)}
              </p>
              <ul className="list-disc pl-4 space-y-1 text-amber-900/90">
                <li>
                  Dejará de aparecer en el listado de inscriptos activos y en los conteos operativos.
                </li>
                <li>
                  Su pago original y todos sus comprobantes se conservarán intactos en el historial.
                </li>
                <li>
                  Se registrará una <strong>devolución pendiente</strong> por{" "}
                  <strong>{formatPrecio(montoReembolsable)}</strong> hasta que confirmes la
                  entrega del dinero desde la pestaña <em>Bajas y devoluciones</em>.
                </li>
              </ul>
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-1.5 text-xs text-slate-700">
              <p className="font-bold text-slate-900">
                Este participante no tiene dinero propio reembolsable ($0).
              </p>
              <p>
                Al confirmar la baja administrativa, dejará de contabilizarse como inscripto activo
                sin generar devolución en efectivo a la familia. Se conservará el registro de la baja
                para auditoría.
              </p>
            </div>
          )}

          {tieneBecaAplicada && (
            <div className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-4 space-y-1.5 text-xs text-indigo-950">
              <p className="font-extrabold text-indigo-900">
                🤝 Beca / Fondo de etapa aplicada: {formatPrecio(montoBeca)}
              </p>
              <p className="text-indigo-900/90">
                Este monto <strong>no genera devolución en efectivo a la familia</strong>: al
                confirmar la baja, retornará automáticamente al fondo de becas de su etapa de origen
                y el pago de beca quedará marcado como <code>REVERTIDO</code>.
              </p>
            </div>
          )}

          {montoPendienteRevision > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900">
              <strong>Atención:</strong> tiene {pagosPendientesRevision.length} pago(s) en revisión
              por {formatPrecio(montoPendienteRevision)} que aún no fueron aprobados (no se incluyen
              en la devolución).
            </div>
          )}

          {tienePagosReembolsables && (
            <div>
              <label
                htmlFor="medio-devolucion-select"
                className="mb-1 block text-xs font-bold text-slate-700"
              >
                Medio previsto de devolución
              </label>
              <select
                id="medio-devolucion-select"
                value={medioDevolucion}
                onChange={(e) => setMedioDevolucion(e.target.value as MedioDevolucion)}
                disabled={isPending}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-500/20"
              >
                <option value="EFECTIVO">Efectivo</option>
                <option value="TRANSFERENCIA">Transferencia bancaria</option>
                <option value="OTRO">Otro</option>
              </select>
            </div>
          )}

          <div>
            <label
              htmlFor="motivo-baja-input"
              className="mb-1 block text-xs font-bold text-slate-700"
            >
              Motivo u observaciones (opcional)
            </label>
            <textarea
              id="motivo-baja-input"
              rows={2}
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              disabled={isPending}
              placeholder="Ej: La familia avisó que no podrá asistir al campamento."
              className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-xs text-slate-900 focus:border-rose-500 focus:outline-none focus:ring-2 focus:ring-rose-500/20 resize-none"
            />
          </div>

          {/* Doble confirmación obligatoria para evitar bajas accidentales */}
          <label className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50/60 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmadoCheckbox}
              onChange={(e) => setConfirmadoCheckbox(e.target.checked)}
              disabled={isPending}
              className="mt-0.5 h-4 w-4 rounded border-rose-300 accent-rose-600 cursor-pointer"
            />
            <span className="text-xs font-semibold text-rose-950">
              Confirmo que deseo dar de baja administrativamente a{" "}
              <strong>
                {inscripto.apellido}, {inscripto.nombre}
              </strong>{" "}
              (DNI {inscripto.dni}).
            </span>
          </label>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs font-semibold text-rose-800"
            >
              {error}
            </div>
          )}

          {exito && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-bold text-emerald-800">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
              <span>Baja administrativa registrada correctamente.</span>
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={isPending}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={!confirmadoCheckbox || isPending || exito}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-rose-700 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-rose-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isPending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Registrando baja…
                </>
              ) : (
                <>
                  <UserMinus className="h-3.5 w-3.5" />
                  Confirmar baja administrativa
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
