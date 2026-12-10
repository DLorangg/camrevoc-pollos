"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Wallet,
  ArrowUpCircle,
  ArrowDownCircle,
  RotateCcw,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Plus,
  Minus,
} from "lucide-react";
import type {
  CategoriaMovimientoSaldo,
  ResumenSaldoPersona,
  TipoMovimientoSaldo,
} from "@/types/campamento";
import {
  registrarMovimientoSaldoAction,
  revertirMovimientoSaldoAction,
} from "@/app/campamento/actions/saldos-actions";
import { formatPrecio } from "@/config/campamento";

interface SaldoPersonaPanelProps {
  resumen: ResumenSaldoPersona | null;
  migracionPendiente?: boolean;
}

const CATEGORIA_LABELS: Record<CategoriaMovimientoSaldo, string> = {
  VENTA_RAVIOLES: "Venta de ravioles",
  CAMPAMENTO: "Campamento",
  DEVOLUCION: "Devolución",
  BUZOS: "Buzos",
  OTRO: "Otro",
};

const fmtFecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

function generarClaveIdempotenciaManual(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `manual:${crypto.randomUUID()}`;
  }
  return `manual:${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function SaldoPersonaPanel({
  resumen,
  migracionPendiente = false,
}: SaldoPersonaPanelProps) {
  const router = useRouter();
  const [filtroCategoria, setFiltroCategoria] = useState<string>("TODAS");
  const [filtroTipo, setFiltroTipo] = useState<string>("TODOS");
  const [filtroPeriodo, setFiltroPeriodo] = useState<string>("TODOS");

  // Formulario de nuevo movimiento (crédito o débito)
  const [modoFormulario, setModoFormulario] = useState<TipoMovimientoSaldo | null>(null);
  const [operacionIdempotencyKey, setOperacionIdempotencyKey] = useState<string | null>(null);
  const [importe, setImporte] = useState("");
  const [concepto, setConcepto] = useState("");
  const [categoria, setCategoria] = useState<CategoriaMovimientoSaldo>("OTRO");
  const [responsable, setResponsable] = useState("Admin General");
  const [referenciaOrigen, setReferenciaOrigen] = useState("");

  // Formulario de reversión
  const [revirtiendoId, setRevirtiendoId] = useState<string | null>(null);
  const [motivoReversion, setMotivoReversion] = useState("");

  const [isPending, startTransition] = useTransition();
  const submittingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const movimientos = useMemo(() => resumen?.movimientos || [], [resumen]);
  const revertidosSet = useMemo(
    () => new Set(resumen?.movimientosRevertidosIds || []),
    [resumen],
  );

  const periodosDisponibles = useMemo(() => {
    const set = new Set<string>();
    for (const m of movimientos) {
      if (m.created_at && m.created_at.length >= 7) {
        set.add(m.created_at.slice(0, 7));
      }
    }
    return Array.from(set).sort().reverse();
  }, [movimientos]);

  const movimientosFiltrados = useMemo(() => {
    return movimientos.filter((m) => {
      if (filtroCategoria !== "TODAS" && m.categoria !== filtroCategoria) return false;
      if (filtroTipo !== "TODOS" && m.tipo !== filtroTipo) return false;
      if (filtroPeriodo !== "TODOS" && !m.created_at.startsWith(filtroPeriodo)) return false;
      return true;
    });
  }, [movimientos, filtroCategoria, filtroTipo, filtroPeriodo]);

  if (migracionPendiente) {
    return (
      <section className="rounded-2xl border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-900">
        <p className="font-bold">Saldo a favor (migración SQL pendiente)</p>
        <p className="mt-1 text-[11px]">
          Ejecutá manualmente <code>docs/sql/2026-campamento-saldos-favor.sql</code> en Supabase
          para habilitar el historial de saldos a favor por persona.
        </p>
      </section>
    );
  }

  if (!resumen) {
    return (
      <section className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-500">
        <div className="flex items-center gap-2 font-bold text-slate-700">
          <Wallet className="h-4 w-4 text-emerald-600" />
          <span>Saldo a favor</span>
        </div>
        <p className="mt-1 text-[11px]">
          Esta persona aún no posee registro vinculado en la tabla <code>personas</code>.
        </p>
      </section>
    );
  }

  const handleSubmitMovimiento = (e: React.FormEvent) => {
    e.preventDefault();
    if (!modoFormulario || isPending || submittingRef.current) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const importeNum = Number(importe);
    if (!Number.isSafeInteger(importeNum) || importeNum <= 0) {
      setErrorMsg("Ingresá un importe entero mayor a $0.");
      return;
    }
    if (modoFormulario === "DEBITO" && importeNum > resumen.saldoDisponible) {
      setErrorMsg(
        `El débito (${formatPrecio(importeNum)}) supera el saldo disponible (${formatPrecio(resumen.saldoDisponible)}).`,
      );
      return;
    }

    // Reutilizar la misma clave durante reintentos de la misma operación (H-01)
    const claveOperacion = operacionIdempotencyKey || generarClaveIdempotenciaManual();
    if (!operacionIdempotencyKey) {
      setOperacionIdempotencyKey(claveOperacion);
    }

    submittingRef.current = true;
    startTransition(async () => {
      try {
        const res = await registrarMovimientoSaldoAction({
          personaId: resumen.persona.id,
          tipo: modoFormulario,
          importe: importeNum,
          concepto: concepto.trim(),
          categoria,
          responsable: responsable.trim() || "Admin General",
          referenciaOrigen: referenciaOrigen.trim() || null,
          idempotencyKey: claveOperacion,
        });

        if (res.ok) {
          setSuccessMsg(
            res.alreadyExisted
              ? "Este movimiento ya había sido registrado previamente (idempotencia confirmada)."
              : modoFormulario === "CREDITO"
              ? `Crédito de ${formatPrecio(importeNum)} acreditado correctamente.`
              : `Débito de ${formatPrecio(importeNum)} registrado correctamente.`,
          );
          setModoFormulario(null);
          setOperacionIdempotencyKey(null);
          setImporte("");
          setConcepto("");
          setReferenciaOrigen("");
          router.refresh();
        } else {
          setErrorMsg(res.error || "No se pudo registrar el movimiento.");
        }
      } finally {
        submittingRef.current = false;
      }
    });
  };

  const handleConfirmarReversion = (movimientoId: string) => {
    if (isPending) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    startTransition(async () => {
      const res = await revertirMovimientoSaldoAction({
        movimientoId,
        motivo: motivoReversion.trim(),
        responsable: responsable.trim() || "Admin General",
      });

      if (res.ok) {
        setSuccessMsg("Reversión registrada mediante movimiento compensatorio.");
        setRevirtiendoId(null);
        setMotivoReversion("");
        router.refresh();
      } else {
        setErrorMsg(res.error || "No se pudo revertir el movimiento.");
      }
    });
  };

  return (
    <section className="rounded-2xl border border-emerald-200 bg-white p-4 space-y-4">
      {/* Cabecera */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Wallet className="h-4 w-4 text-emerald-600" />
          <h3 className="text-sm font-extrabold uppercase tracking-wider text-slate-900">
            Saldo a favor e historial económico
          </h3>
          {!resumen.tieneInscripcionActiva && (
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">
              Sin inscripción activa en campamento
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setErrorMsg(null);
              setSuccessMsg(null);
              const nextModo = modoFormulario === "CREDITO" ? null : "CREDITO";
              setModoFormulario(nextModo);
              setOperacionIdempotencyKey(nextModo ? generarClaveIdempotenciaManual() : null);
              setCategoria("OTRO");
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-700 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            Acreditar
          </button>
          <button
            type="button"
            onClick={() => {
              setErrorMsg(null);
              setSuccessMsg(null);
              const nextModo = modoFormulario === "DEBITO" ? null : "DEBITO";
              setModoFormulario(nextModo);
              setOperacionIdempotencyKey(nextModo ? generarClaveIdempotenciaManual() : null);
              setCategoria("CAMPAMENTO");
            }}
            disabled={resumen.saldoDisponible <= 0}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-bold text-rose-800 hover:bg-rose-100 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Minus className="h-3.5 w-3.5" />
            Registrar débito
          </button>
        </div>
      </div>

      {/* Tarjetas de Resumen */}
      <div className="grid grid-cols-3 gap-2.5">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
          <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-800">
            Saldo disponible
          </span>
          <p className="mt-0.5 text-lg font-black text-emerald-900">
            {formatPrecio(resumen.saldoDisponible)}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Total créditos
          </span>
          <p className="mt-0.5 text-lg font-black text-emerald-700">
            +{formatPrecio(resumen.totalCreditos)}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Total débitos
          </span>
          <p className="mt-0.5 text-lg font-black text-rose-700">
            -{formatPrecio(resumen.totalDebitos)}
          </p>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs font-semibold text-rose-800"
        >
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-xs font-semibold text-emerald-800"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Formulario de Acreditación o Débito */}
      {modoFormulario && (
        <form
          onSubmit={handleSubmitMovimiento}
          className={`rounded-xl border p-3.5 space-y-3 text-xs ${
            modoFormulario === "CREDITO"
              ? "border-emerald-200 bg-emerald-50/40"
              : "border-rose-200 bg-rose-50/40"
          }`}
        >
          <p className="font-extrabold text-slate-900">
            {modoFormulario === "CREDITO"
              ? "Registrar nuevo crédito a favor"
              : `Registrar débito (máximo disponible: ${formatPrecio(resumen.saldoDisponible)})`}
          </p>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-700">
                Importe entero ($) *
              </label>
              <input
                type="number"
                min={1}
                max={modoFormulario === "DEBITO" ? resumen.saldoDisponible : 100000000}
                step={1}
                required
                value={importe}
                onChange={(e) => setImporte(e.target.value)}
                disabled={isPending}
                placeholder="Ej: 25000"
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-700">Categoría *</label>
              <select
                value={categoria}
                onChange={(e) => setCategoria(e.target.value as CategoriaMovimientoSaldo)}
                disabled={isPending}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800"
              >
                {Object.entries(CATEGORIA_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-bold text-slate-700">
              Concepto / descripción *
            </label>
            <input
              type="text"
              required
              minLength={2}
              maxLength={240}
              value={concepto}
              onChange={(e) => setConcepto(e.target.value)}
              disabled={isPending}
              placeholder={
                modoFormulario === "CREDITO"
                  ? "Ej: Ganancia por actividad solidaria"
                  : "Ej: Aplicación parcial a cuota de campamento"
              }
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-700">
                Responsable *
              </label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={responsable}
                onChange={(e) => setResponsable(e.target.value)}
                disabled={isPending}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-700">
                Referencia de origen (opcional)
              </label>
              <input
                type="text"
                maxLength={200}
                value={referenciaOrigen}
                onChange={(e) => setReferenciaOrigen(e.target.value)}
                disabled={isPending}
                placeholder="Ej: recibo-042"
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setModoFormulario(null)}
              disabled={isPending}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isPending}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold text-white cursor-pointer disabled:opacity-50 ${
                modoFormulario === "CREDITO"
                  ? "bg-emerald-600 hover:bg-emerald-700"
                  : "bg-rose-700 hover:bg-rose-800"
              }`}
            >
              {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {modoFormulario === "CREDITO" ? "Confirmar crédito" : "Confirmar débito"}
            </button>
          </div>
        </form>
      )}

      {/* Filtros del historial */}
      {movimientos.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <select
            value={filtroCategoria}
            onChange={(e) => setFiltroCategoria(e.target.value)}
            aria-label="Filtrar por categoría"
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-semibold text-slate-700"
          >
            <option value="TODAS">Todas las categorías</option>
            {Object.entries(CATEGORIA_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>

          <select
            value={filtroTipo}
            onChange={(e) => setFiltroTipo(e.target.value)}
            aria-label="Filtrar por tipo"
            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-semibold text-slate-700"
          >
            <option value="TODOS">Créditos y débitos</option>
            <option value="CREDITO">Solo créditos</option>
            <option value="DEBITO">Solo débitos</option>
          </select>

          {periodosDisponibles.length > 0 && (
            <select
              value={filtroPeriodo}
              onChange={(e) => setFiltroPeriodo(e.target.value)}
              aria-label="Filtrar por período"
              className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-semibold text-slate-700"
            >
              <option value="TODOS">Todos los períodos</option>
              {periodosDisponibles.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {/* Historial cronológico */}
      {movimientosFiltrados.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-400">
          {movimientos.length === 0
            ? "Esta persona no tiene movimientos de saldo registrados todavía."
            : "No hay movimientos que coincidan con los filtros seleccionados."}
        </p>
      ) : (
        <div className="space-y-2">
          {movimientosFiltrados.map((m) => {
            const esCredito = m.tipo === "CREDITO";
            const yaRevertido = revertidosSet.has(m.id);
            const esReversion = Boolean(m.reversion_de_id);

            return (
              <div
                key={m.id}
                className={`rounded-xl border p-3 text-xs space-y-1.5 ${
                  esCredito
                    ? "border-emerald-200 bg-emerald-50/30"
                    : "border-rose-200 bg-rose-50/30"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {esCredito ? (
                      <ArrowUpCircle className="h-4 w-4 text-emerald-600 shrink-0" />
                    ) : (
                      <ArrowDownCircle className="h-4 w-4 text-rose-600 shrink-0" />
                    )}
                    <span
                      className={`text-sm font-black ${
                        esCredito ? "text-emerald-800" : "text-rose-800"
                      }`}
                    >
                      {esCredito ? "+" : "-"}
                      {formatPrecio(m.importe)}
                    </span>
                    <span className="rounded-md bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                      {CATEGORIA_LABELS[m.categoria] || m.categoria}
                    </span>
                    {yaRevertido && (
                      <span className="rounded-md bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                        REVERTIDO
                      </span>
                    )}
                    {esReversion && (
                      <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                        COMPENSATORIO
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-400">
                    {fmtFecha.format(new Date(m.created_at))}
                  </span>
                </div>

                <p className="font-semibold text-slate-800">{m.concepto}</p>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span>
                    Responsable: <strong className="text-slate-700">{m.responsable}</strong>
                    {m.referencia_origen && (
                      <>
                        {" "}
                        · Ref: <span className="font-mono">{m.referencia_origen}</span>
                      </>
                    )}
                  </span>

                  {!yaRevertido && !esReversion && revirtiendoId !== m.id && (
                    m.referencia_origen?.startsWith("campamento:solicitud-saldo:") ? (
                      <span className="text-[10px] font-semibold text-amber-800">
                        Gestionar reversión desde «Solicitudes Saldo»
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setErrorMsg(null);
                          setSuccessMsg(null);
                          setRevirtiendoId(m.id);
                          setMotivoReversion("");
                        }}
                        className="inline-flex items-center gap-1 font-bold text-slate-600 hover:text-rose-700 cursor-pointer"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Revertir
                      </button>
                    )
                  )}
                </div>

                {revirtiendoId === m.id && (
                  <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 space-y-2">
                    <p className="text-[11px] font-bold text-amber-950">
                      Crear movimiento compensatorio inverso (no borra el registro original)
                    </p>
                    <input
                      type="text"
                      value={motivoReversion}
                      onChange={(e) => setMotivoReversion(e.target.value)}
                      disabled={isPending}
                      placeholder="Motivo de la reversión (mín. 3 caracteres)..."
                      className="w-full rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setRevirtiendoId(null)}
                        disabled={isPending}
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmarReversion(m.id)}
                        disabled={isPending || motivoReversion.trim().length < 3}
                        className="rounded-lg bg-rose-700 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-800 cursor-pointer disabled:opacity-50"
                      >
                        {isPending ? "Revirtiendo…" : "Confirmar reversión"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
