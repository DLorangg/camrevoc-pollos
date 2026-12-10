"use client";

import { useMemo, useState, useTransition } from "react";
import { AlertTriangle, Loader2, ShieldAlert, UserCheck, UserPlus, X } from "lucide-react";
import { ETAPAS_RAVIOLES } from "@/config/ravioles";
import {
  corregirIdentidadExcepcionRaviolesAction,
  resolverIdentidadPedidoRaviolesAction,
} from "@/app/ravioles/actions/admin-actions";
import { normalizarTextoBusqueda } from "@/lib/ravioles/domain";
import type { PersonaCampamento } from "@/types/campamento";
import type { RaviolesPedidoAdmin } from "@/types/ravioles";

interface ResolverIdentidadModalProps {
  pedido: RaviolesPedidoAdmin;
  personas: PersonaCampamento[];
  responsable: string;
  onClose: () => void;
  onResolved: (msg: string) => void;
}

export default function ResolverIdentidadModal({
  pedido,
  personas,
  responsable,
  onClose,
  onResolved,
}: ResolverIdentidadModalProps) {
  const personaMismoDni = useMemo(
    () => personas.find((p) => p.dni === pedido.dni) ?? null,
    [personas, pedido.dni],
  );

  const [apellidoAlta, setApellidoAlta] = useState(pedido.apellido);
  const [nombreAlta, setNombreAlta] = useState(pedido.nombre);
  const [etapaAlta, setEtapaAlta] = useState(pedido.etapa || "");
  const [confirmarAlta, setConfirmarAlta] = useState(false);

  // Flujo explícito separado de excepción administrativa (typo de DNI)
  const [mostrarExcepcion, setMostrarExcepcion] = useState(false);
  const [busquedaExcepcion, setBusquedaExcepcion] = useState("");
  const [personaExcepcionId, setPersonaExcepcionId] = useState("");
  const [motivoExcepcion, setMotivoExcepcion] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const candidatasExcepcion = useMemo(() => {
    const q = normalizarTextoBusqueda(busquedaExcepcion);
    const digits = busquedaExcepcion.replace(/\D/g, "");
    return personas
      .filter((p) => p.dni !== pedido.dni)
      .filter((p) => {
        if (!q && !digits) return true;
        const full = normalizarTextoBusqueda(`${p.apellido} ${p.nombre}`);
        return (q.length > 0 && full.includes(q)) || (digits.length > 0 && p.dni.includes(digits));
      })
      .slice(0, 30);
  }, [personas, pedido.dni, busquedaExcepcion]);

  const handleVincularExacto = () => {
    if (!personaMismoDni) return;
    setError(null);
    startTransition(async () => {
      const res = await resolverIdentidadPedidoRaviolesAction({
        modo: "VINCULAR_EXISTENTE",
        pedidoId: pedido.id,
        responsable,
        personaId: personaMismoDni.id,
      });
      if (!res.ok) {
        setError(res.error || "No se pudo vincular la persona.");
        return;
      }
      onResolved("Identidad verificada y vinculada por coincidencia exacta de DNI.");
    });
  };

  const handleCrearPersona = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!confirmarAlta) {
      setError("Marcá la confirmación explícita antes de dar de alta la persona en el padrón.");
      return;
    }
    startTransition(async () => {
      const res = await resolverIdentidadPedidoRaviolesAction({
        modo: "CREAR_PERSONA",
        pedidoId: pedido.id,
        responsable,
        dni: pedido.dni,
        apellido: apellidoAlta.trim(),
        nombre: nombreAlta.trim(),
        etapa: etapaAlta.trim() || null,
      });
      if (!res.ok) {
        setError(res.error || "No se pudo dar de alta la persona.");
        return;
      }
      onResolved("Persona dada de alta en el padrón y vinculada al pedido.");
    });
  };

  const handleRegistrarExcepcion = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!personaExcepcionId) {
      setError("Seleccioná la persona real del padrón.");
      return;
    }
    if (motivoExcepcion.trim().length < 10) {
      setError("Ingresá un motivo detallado de al menos 10 caracteres.");
      return;
    }
    startTransition(async () => {
      const res = await corregirIdentidadExcepcionRaviolesAction({
        pedidoId: pedido.id,
        responsable,
        personaId: personaExcepcionId,
        motivo: motivoExcepcion.trim(),
      });
      if (!res.ok) {
        setError(res.error || "No se pudo registrar la excepción de identidad.");
        return;
      }
      onResolved("Excepción administrativa de identidad registrada con auditoría.");
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl sm:p-6">
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-base font-extrabold text-slate-900">
              Verificar identidad del pedido RAV-{pedido.id.slice(0, 8).toUpperCase()}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Declarado: <strong>{pedido.nombre} {pedido.apellido}</strong> · DNI{" "}
              <strong className="font-mono">{pedido.dni}</strong>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {error && (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800">
            {error}
          </div>
        )}

        <div className="mt-4 space-y-5">
          {/* Opción 1: Persona con DNI exacto ya existe en padrón */}
          {personaMismoDni ? (
            <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4">
              <div className="flex items-center gap-2 text-emerald-900">
                <UserCheck className="h-4 w-4 text-emerald-600" />
                <h4 className="text-sm font-bold">Coincidencia exacta de DNI encontrada</h4>
              </div>
              <p className="text-xs text-slate-700">
                Existe en <code>public.personas</code>:{" "}
                <strong>
                  {personaMismoDni.apellido}, {personaMismoDni.nombre}
                </strong>{" "}
                (DNI <span className="font-mono">{personaMismoDni.dni}</span> ·{" "}
                {personaMismoDni.etapa_referencia || "Sin etapa"}).
              </p>
              <button
                type="button"
                disabled={isPending}
                onClick={handleVincularExacto}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Vincular persona (DNI exacto)
              </button>
            </div>
          ) : (
            /* Opción 2: Dar de alta persona con el DNI exacto del pedido */
            <form
              onSubmit={handleCrearPersona}
              className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4"
            >
              <div className="flex items-center gap-2 text-slate-900">
                <UserPlus className="h-4 w-4 text-amber-600" />
                <h4 className="text-sm font-bold">
                  Dar de alta en el padrón con DNI {pedido.dni}
                </h4>
              </div>
              <p className="text-xs text-slate-600">
                No existe ninguna persona con el DNI <span className="font-mono">{pedido.dni}</span>{" "}
                en el padrón. Verificá el nombre contra el comprobante antes de crear el registro.
              </p>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600">Nombre *</label>
                  <input
                    type="text"
                    value={nombreAlta}
                    onChange={(e) => setNombreAlta(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    required
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600">Apellido *</label>
                  <input
                    type="text"
                    value={apellidoAlta}
                    onChange={(e) => setApellidoAlta(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600">Etapa</label>
                <select
                  value={etapaAlta}
                  onChange={(e) => setEtapaAlta(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                >
                  <option value="">Sin etapa</option>
                  {ETAPAS_RAVIOLES.map((et) => (
                    <option key={et} value={et}>
                      {et}
                    </option>
                  ))}
                </select>
              </div>

              <label className="flex cursor-pointer items-start gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={confirmarAlta}
                  onChange={(e) => setConfirmarAlta(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600"
                />
                <span>
                  Confirmo explícitamente el alta de esta persona en <code>public.personas</code>{" "}
                  con el DNI <strong>{pedido.dni}</strong>.
                </span>
              </label>

              <button
                type="submit"
                disabled={isPending || !confirmarAlta}
                className="inline-flex items-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
              >
                {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Crear persona y vincular
              </button>
            </form>
          )}

          {/* Flujo separado de Excepción Administrativa (typo de DNI) */}
          <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4">
            <button
              type="button"
              onClick={() => setMostrarExcepcion((v) => !v)}
              className="flex w-full items-center justify-between text-left text-xs font-bold text-amber-900"
            >
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert className="h-4 w-4 text-amber-600" />
                Excepción administrativa: el animador tipeó mal su DNI
              </span>
              <span className="text-[11px] underline">
                {mostrarExcepcion ? "Ocultar" : "Abrir flujo excepcional"}
              </span>
            </button>

            {mostrarExcepcion && (
              <form onSubmit={handleRegistrarExcepcion} className="mt-3 space-y-3 border-t border-amber-200 pt-3">
                <div className="flex items-start gap-2 rounded-lg bg-amber-100/70 p-2.5 text-[11px] text-amber-950">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <p>
                    Este flujo vincula el pedido a una persona con <strong>DNI diferente</strong>. El
                    DNI original declarado (<span className="font-mono">{pedido.dni}</span>) se
                    conserva inmutable y la excepción queda auditada con responsable y motivo.
                  </p>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700">
                    Buscar persona en el padrón (nombre o DNI)
                  </label>
                  <input
                    type="text"
                    value={busquedaExcepcion}
                    onChange={(e) => setBusquedaExcepcion(e.target.value)}
                    placeholder="Filtrar padrón..."
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700">
                    Persona destino verificada *
                  </label>
                  <select
                    value={personaExcepcionId}
                    onChange={(e) => setPersonaExcepcionId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                    required
                  >
                    <option value="">Seleccionar persona...</option>
                    {candidatasExcepcion.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.apellido}, {p.nombre} — DNI {p.dni} ({p.etapa_referencia || "Sin etapa"})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-slate-700">
                    Motivo obligatorio de la excepción (mínimo 10 caracteres) *
                  </label>
                  <textarea
                    rows={2}
                    value={motivoExcepcion}
                    onChange={(e) => setMotivoExcepcion(e.target.value)}
                    placeholder="Ej: Error de tipeo en el último dígito del DNI verificado contra comprobante de transferencia"
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                    required
                  />
                </div>

                <button
                  type="submit"
                  disabled={isPending}
                  className="inline-flex items-center gap-2 rounded-xl bg-amber-700 px-4 py-2 text-xs font-bold text-white hover:bg-amber-800 disabled:opacity-60"
                >
                  {isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Registrar excepción auditada
                </button>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
