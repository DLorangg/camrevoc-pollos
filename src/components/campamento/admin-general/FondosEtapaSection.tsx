"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  HeartHandshake,
  PlusCircle,
  ArrowLeftRight,
  Gift,
  RotateCcw,
  FileText,
  ExternalLink,
  AlertCircle,
  CheckCircle2,
  Loader2,
  X,
  Upload,
  Search,
  Sparkles,
} from "lucide-react";
import type {
  CategoriaMovimientoFondoEtapa,
  InscriptoAdminGeneral,
  MovimientoFondoEtapa,
  PagoPendienteConExcedenteAdmin,
  ResumenFondoEtapa,
  TipoErrorCargaSaldos,
} from "@/types/campamento";
import { formatPrecio } from "@/config/campamento";
import { normalizarEtapa } from "@/config/campamento-coordinadores";
import {
  aprobarPagoConExcedenteFondoAction,
  asignarBecasEtapaAction,
  prepararSubidaComprobanteFondoEtapaAction,
  registrarIngresoFondoEtapaAction,
  revertirBecaEtapaAction,
  transferirFondoEtapaAction,
} from "@/app/campamento/actions/fondos-etapa-actions";
import { obtenerUrlFirmadaComprobanteFondoEtapa } from "@/app/campamento/actions/comprobantes-privados";

interface FondosEtapaSectionProps {
  resumenesPorEtapa: ResumenFondoEtapa[];
  movimientos: MovimientoFondoEtapa[];
  pagosPendientesConExcedente: PagoPendienteConExcedenteAdmin[];
  saldoDisponibleTotalGlobal: number;
  inscriptosActivos: InscriptoAdminGeneral[];
  migracionPendiente?: boolean;
  errorCarga?: string | null;
  errorTipo?: TipoErrorCargaSaldos | null;
}

const CATEGORIA_LABELS: Record<CategoriaMovimientoFondoEtapa, string> = {
  DONACION_MANUAL: "Donación manual",
  EXCEDENTE_PAGO: "Excedente de pago",
  ASIGNACION_BECA: "Asignación de beca",
  REVERSION_BECA: "Reversión de beca",
  REINTEGRO_BAJA: "Reintegro por baja",
  TRANSFERENCIA_ENTRADA: "Transferencia recibida",
  TRANSFERENCIA_SALIDA: "Transferencia enviada",
};

const EXTENSIONES_PERMITIDAS = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);
const ACCEPT_COMPROBANTE =
  ".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf";
const MIN_COMPROBANTE_BYTES = 12;
const MAX_COMPROBANTE_BYTES = 10 * 1024 * 1024;

const fmtFecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function calcularHuellaYCabecera(
  file: File,
): Promise<{ sha256: string; cabeceraHex: string }> {
  const ab = await file.arrayBuffer();
  const view = new Uint8Array(ab);
  const headerSlice = view.subarray(0, Math.min(16, view.byteLength));
  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", ab);
  return {
    sha256: bytesToHex(new Uint8Array(digestBuffer)),
    cabeceraHex: bytesToHex(headerSlice),
  };
}

function validarArchivoComprobante(file: File): string | null {
  if (!Number.isFinite(file.size) || file.size < MIN_COMPROBANTE_BYTES) {
    return "El archivo seleccionado está vacío o dañado.";
  }
  if (file.size > MAX_COMPROBANTE_BYTES) {
    return "El comprobante supera el límite máximo permitido de 10 MB.";
  }
  const lower = file.name.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  if (!EXTENSIONES_PERMITIDAS.has(ext)) {
    return "Formato no admitido. Elegí JPG, PNG, WEBP o PDF.";
  }
  return null;
}

function generarClaveIdempotencia(prefijo: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefijo}:${crypto.randomUUID()}`;
  }
  return `${prefijo}:${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function FondosEtapaSection({
  resumenesPorEtapa,
  movimientos,
  pagosPendientesConExcedente,
  saldoDisponibleTotalGlobal,
  inscriptosActivos,
  migracionPendiente = false,
  errorCarga = null,
  errorTipo = null,
}: FondosEtapaSectionProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [notice, setNotice] = useState<{ tipo: "success" | "error"; mensaje: string } | null>(null);

  // Filtros de historial
  const [filtroEtapa, setFiltroEtapa] = useState<string>("TODAS");
  const [filtroCategoria, setFiltroCategoria] = useState<string>("TODAS");
  const [abriendoCompId, setAbriendoCompId] = useState<string | null>(null);

  // ── Modal 1: Donación manual ──
  const [mostrarDonacion, setMostrarDonacion] = useState(false);
  const [donEtapa, setDonEtapa] = useState("1");
  const [donMonto, setDonMonto] = useState("");
  const [donConcepto, setDonConcepto] = useState("");
  const [donResponsable, setDonResponsable] = useState("Admin General");
  const [donDonante, setDonDonante] = useState("");
  const [donNota, setDonNota] = useState("");
  const [donArchivo, setDonArchivo] = useState<File | null>(null);
  const [donIdemKey, setDonIdemKey] = useState<string | null>(null);
  const [donError, setDonError] = useState<string | null>(null);
  const [donSubiendo, setDonSubiendo] = useState(false);
  const donFileRef = useRef<HTMLInputElement>(null);

  // ── Modal 2: Aprobar pago con excedente ──
  const [excedenteTarget, setExcedenteTarget] = useState<PagoPendienteConExcedenteAdmin | null>(
    null,
  );
  const [excResponsable, setExcResponsable] = useState("Admin General");
  const [excDonante, setExcDonante] = useState("");
  const [excNota, setExcNota] = useState("");
  const [excError, setExcError] = useState<string | null>(null);

  // ── Modal 3: Asignar becas ──
  const [mostrarAsignar, setMostrarAsignar] = useState(false);
  const [asigEtapa, setAsigEtapa] = useState<string>("");
  const [asigBusqueda, setAsigBusqueda] = useState("");
  const [asigMontos, setAsigMontos] = useState<Record<string, string>>({});
  const [asigResponsable, setAsigResponsable] = useState("Admin General");
  const [asigNota, setAsigNota] = useState("");
  const [asigConfirmado, setAsigConfirmado] = useState(false);
  const [asigIdemKey, setAsigIdemKey] = useState<string | null>(null);
  const [asigError, setAsigError] = useState<string | null>(null);

  // ── Modal 4: Transferir entre etapas ──
  const [mostrarTransferir, setMostrarTransferir] = useState(false);
  const [trOrigen, setTrOrigen] = useState("");
  const [trDestino, setTrDestino] = useState("");
  const [trMonto, setTrMonto] = useState("");
  const [trConcepto, setTrConcepto] = useState("");
  const [trResponsable, setTrResponsable] = useState("Admin General");
  const [trNota, setTrNota] = useState("");
  const [trIdemKey, setTrIdemKey] = useState<string | null>(null);
  const [trError, setTrError] = useState<string | null>(null);

  // ── Modal 5: Revertir asignación de beca ──
  const [revTarget, setRevTarget] = useState<MovimientoFondoEtapa | null>(null);
  const [revMotivo, setRevMotivo] = useState("");
  const [revResponsable, setRevResponsable] = useState("Admin General");
  const [revError, setRevError] = useState<string | null>(null);

  const etapasConSaldo = useMemo(
    () => resumenesPorEtapa.filter((r) => r.saldoDisponible > 0),
    [resumenesPorEtapa],
  );

  const resumenAsigEtapa = useMemo(
    () => resumenesPorEtapa.find((r) => r.etapa === asigEtapa) || null,
    [resumenesPorEtapa, asigEtapa],
  );

  const crvquistasElegibles = useMemo(() => {
    if (!asigEtapa) return [];
    const q = asigBusqueda.trim().toLowerCase();
    return inscriptosActivos.filter((ins) => {
      if (normalizarEtapa(ins.etapa) !== asigEtapa) return false;
      if (String(ins.rol || "").trim().toUpperCase() !== "CRVQUISTA") return false;
      if (ins.saldoRestante <= 0) return false;
      if (!q) return true;
      const full = `${ins.apellido} ${ins.nombre} ${ins.dni}`.toLowerCase();
      return full.includes(q);
    });
  }, [inscriptosActivos, asigEtapa, asigBusqueda]);

  const asignacionesSeleccionadas = useMemo(() => {
    const items: Array<{ inscripto: InscriptoAdminGeneral; monto: number; excedeDeuda: boolean }> =
      [];
    for (const [id, rawVal] of Object.entries(asigMontos)) {
      const n = Number(rawVal);
      if (!Number.isFinite(n) || n <= 0) continue;
      const ins = inscriptosActivos.find((i) => i.id === id);
      if (!ins) continue;
      const monto = Math.trunc(n);
      items.push({ inscripto: ins, monto, excedeDeuda: monto > ins.saldoRestante });
    }
    return items;
  }, [asigMontos, inscriptosActivos]);

  const totalAsignacionActual = useMemo(
    () => asignacionesSeleccionadas.reduce((acc, item) => acc + item.monto, 0),
    [asignacionesSeleccionadas],
  );

  const movimientosFiltrados = useMemo(() => {
    return movimientos.filter((m) => {
      if (filtroEtapa !== "TODAS" && m.etapa !== filtroEtapa) return false;
      if (filtroCategoria !== "TODAS" && m.categoria !== filtroCategoria) return false;
      return true;
    });
  }, [movimientos, filtroEtapa, filtroCategoria]);

  const handleVerComprobante = async (movimientoId: string) => {
    if (abriendoCompId) return;
    setAbriendoCompId(movimientoId);
    setNotice(null);
    try {
      const res = await obtenerUrlFirmadaComprobanteFondoEtapa(movimientoId);
      if (res.ok) {
        window.open(res.signedUrl, "_blank", "noopener,noreferrer");
      } else {
        setNotice({ tipo: "error", mensaje: res.error });
      }
    } catch {
      setNotice({ tipo: "error", mensaje: "No se pudo abrir el comprobante." });
    } finally {
      setAbriendoCompId(null);
    }
  };

  // ── Submit Donación manual ──
  const handleSubmitDonacion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (donSubiendo || isPending) return;
    setDonError(null);

    const montoNum = Number(donMonto);
    if (!Number.isSafeInteger(montoNum) || montoNum <= 0) {
      setDonError("Ingresá un monto entero positivo válido.");
      return;
    }
    if (donConcepto.trim().length < 2) {
      setDonError("Ingresá un concepto descriptivo (mín. 2 caracteres).");
      return;
    }
    if (donArchivo) {
      const errArch = validarArchivoComprobante(donArchivo);
      if (errArch) {
        setDonError(errArch);
        return;
      }
    }

    const clave = donIdemKey || generarClaveIdempotencia("fondo-manual");
    if (!donIdemKey) setDonIdemKey(clave);

    setDonSubiendo(true);
    try {
      let uploadAuthToken: string | null = null;

      if (donArchivo) {
        const { sha256, cabeceraHex } = await calcularHuellaYCabecera(donArchivo);
        const prep = await prepararSubidaComprobanteFondoEtapaAction({
          etapa: donEtapa,
          archivo: {
            nombre: donArchivo.name,
            tamanoBytes: donArchivo.size,
            sha256,
            cabeceraHex,
          },
        });
        if (!prep.ok || !prep.signedUploadUrl || !prep.uploadAuthToken || !prep.contentType || !prep.extension) {
          setDonError(prep.error || "No se pudo autorizar la subida del comprobante.");
          return;
        }

        const normalizedBlob = new File([donArchivo], `comprobante.${prep.extension}`, {
          type: prep.contentType,
        });
        const body = new FormData();
        body.append("cacheControl", "3600");
        body.append("", normalizedBlob);

        const putRes = await fetch(prep.signedUploadUrl, {
          method: "PUT",
          headers: { "x-upsert": "false" },
          body,
        });
        if (!putRes.ok) {
          setDonError("No se pudo subir el comprobante a Storage. Intentá nuevamente.");
          return;
        }
        uploadAuthToken = prep.uploadAuthToken;
      }

      const res = await registrarIngresoFondoEtapaAction({
        etapa: donEtapa,
        monto: montoNum,
        concepto: donConcepto.trim(),
        responsable: donResponsable.trim() || "Admin General",
        donantePrivado: donDonante.trim() || null,
        notaInterna: donNota.trim() || null,
        uploadAuthToken,
        idempotencyKey: clave,
      });

      if (!res.ok) {
        setDonError(res.error || "No se pudo registrar la donación.");
        return;
      }

      setMostrarDonacion(false);
      setDonMonto("");
      setDonConcepto("");
      setDonDonante("");
      setDonNota("");
      setDonArchivo(null);
      setDonIdemKey(null);
      if (donFileRef.current) donFileRef.current.value = "";
      setNotice({
        tipo: "success",
        mensaje: `Donación de ${formatPrecio(montoNum)} registrada en Etapa ${donEtapa}.`,
      });
      router.refresh();
    } catch {
      setDonError("Ocurrió un error al procesar la donación.");
    } finally {
      setDonSubiendo(false);
    }
  };

  // ── Submit Aprobar pago con excedente ──
  const handleConfirmarExcedente = (e: React.FormEvent) => {
    e.preventDefault();
    if (!excedenteTarget || isPending) return;
    setExcError(null);

    startTransition(async () => {
      const res = await aprobarPagoConExcedenteFondoAction({
        pagoId: excedenteTarget.pagoId,
        responsable: excResponsable.trim() || "Admin General",
        donantePrivado: excDonante.trim() || null,
        notaInterna: excNota.trim() || null,
      });

      if (!res.ok) {
        setExcError(res.error || "No se pudo aprobar y desglosar el pago.");
        return;
      }

      setExcedenteTarget(null);
      setExcDonante("");
      setExcNota("");
      setNotice({
        tipo: "success",
        mensaje:
          (res.montoAplicadoCampamento || 0) > 0
            ? `Pago desglosado: ${formatPrecio(res.montoAplicadoCampamento || 0)} aplicado al campamento y ${formatPrecio(res.montoExcedenteFondo || 0)} acreditado al fondo de etapa.`
            : `Cuota ya cubierta: ${formatPrecio(res.montoExcedenteFondo || 0)} derivado íntegramente al fondo de etapa.`,
      });
      router.refresh();
    });
  };

  // ── Submit Asignar becas ──
  const handleSubmitAsignar = (e: React.FormEvent) => {
    e.preventDefault();
    if (isPending || !resumenAsigEtapa) return;
    setAsigError(null);

    if (asignacionesSeleccionadas.length === 0) {
      setAsigError("Ingresá un monto mayor a $0 para al menos un destinatario.");
      return;
    }
    if (asignacionesSeleccionadas.some((x) => x.excedeDeuda)) {
      setAsigError("Uno o más montos superan la deuda pendiente del participante.");
      return;
    }
    if (totalAsignacionActual > resumenAsigEtapa.saldoDisponible) {
      setAsigError(
        `El total (${formatPrecio(totalAsignacionActual)}) supera el saldo disponible (${formatPrecio(resumenAsigEtapa.saldoDisponible)}).`,
      );
      return;
    }
    if (!asigConfirmado) {
      setAsigError("Confirmá la casilla antes de asignar las becas.");
      return;
    }

    const clave = asigIdemKey || generarClaveIdempotencia("beca-lote");
    if (!asigIdemKey) setAsigIdemKey(clave);

    startTransition(async () => {
      const res = await asignarBecasEtapaAction({
        etapa: resumenAsigEtapa.etapa,
        asignaciones: asignacionesSeleccionadas.map((item) => ({
          inscriptoId: item.inscripto.id,
          monto: item.monto,
        })),
        responsable: asigResponsable.trim() || "Admin General",
        notaInterna: asigNota.trim() || null,
        idempotencyKey: clave,
      });

      if (!res.ok) {
        setAsigError(res.error || "No se pudo completar la asignación de becas.");
        return;
      }

      setMostrarAsignar(false);
      setAsigMontos({});
      setAsigNota("");
      setAsigConfirmado(false);
      setAsigIdemKey(null);
      setNotice({
        tipo: "success",
        mensaje: `Se asignaron ${res.asignadosCount || asignacionesSeleccionadas.length} beca(s) por ${formatPrecio(res.totalAsignado || totalAsignacionActual)} desde ${resumenAsigEtapa.nombreEtapa}.`,
      });
      router.refresh();
    });
  };

  // ── Submit Transferencia entre etapas ──
  const handleSubmitTransferir = (e: React.FormEvent) => {
    e.preventDefault();
    if (isPending) return;
    setTrError(null);

    const origenObj = resumenesPorEtapa.find((r) => r.etapa === trOrigen);
    const montoNum = Number(trMonto);
    if (!origenObj || !trDestino || trOrigen === trDestino) {
      setTrError("Seleccioná etapas de origen y destino distintas.");
      return;
    }
    if (!Number.isSafeInteger(montoNum) || montoNum <= 0) {
      setTrError("Ingresá un monto entero positivo válido.");
      return;
    }
    if (montoNum > origenObj.saldoDisponible) {
      setTrError(
        `El monto supera el saldo disponible de ${origenObj.nombreEtapa} (${formatPrecio(origenObj.saldoDisponible)}).`,
      );
      return;
    }
    if (trConcepto.trim().length < 2) {
      setTrError("Ingresá un concepto (mín. 2 caracteres).");
      return;
    }

    const clave = trIdemKey || generarClaveIdempotencia("fondo-transf");
    if (!trIdemKey) setTrIdemKey(clave);

    startTransition(async () => {
      const res = await transferirFondoEtapaAction({
        etapaOrigen: trOrigen,
        etapaDestino: trDestino,
        monto: montoNum,
        concepto: trConcepto.trim(),
        responsable: trResponsable.trim() || "Admin General",
        notaInterna: trNota.trim() || null,
        idempotencyKey: clave,
      });

      if (!res.ok) {
        setTrError(res.error || "No se pudo completar la transferencia.");
        return;
      }

      setMostrarTransferir(false);
      setTrMonto("");
      setTrConcepto("");
      setTrNota("");
      setTrIdemKey(null);
      setNotice({
        tipo: "success",
        mensaje: `Se transfirieron ${formatPrecio(montoNum)} desde Etapa ${trOrigen} hacia Etapa ${trDestino}.`,
      });
      router.refresh();
    });
  };

  // ── Submit Revertir beca ──
  const handleConfirmarReversion = (e: React.FormEvent) => {
    e.preventDefault();
    if (!revTarget || isPending) return;
    setRevError(null);

    if (revMotivo.trim().length < 3) {
      setRevError("Ingresá un motivo de reversión (mín. 3 caracteres).");
      return;
    }

    startTransition(async () => {
      const res = await revertirBecaEtapaAction({
        movimientoId: revTarget.id,
        motivo: revMotivo.trim(),
        responsable: revResponsable.trim() || "Admin General",
      });

      if (!res.ok) {
        setRevError(res.error || "No se pudo revertir la asignación de beca.");
        return;
      }

      setRevTarget(null);
      setRevMotivo("");
      setNotice({
        tipo: "success",
        mensaje: `Beca de ${formatPrecio(revTarget.monto)} revertida y reintegrada al fondo de la Etapa ${revTarget.etapa}.`,
      });
      router.refresh();
    });
  };

  return (
    <section className="space-y-6">
      {errorCarga && !migracionPendiente && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-300 bg-rose-50 p-4 text-xs text-rose-950 space-y-1"
        >
          <div className="flex items-center gap-2 font-bold text-rose-900">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              Error al cargar fondos de etapa{errorTipo ? ` (${errorTipo})` : ""}
            </span>
          </div>
          <p>{errorCarga}</p>
        </div>
      )}

      {migracionPendiente && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950">
          <p className="font-bold">Migración 10 pendiente en Supabase</p>
          <p className="mt-1">
            Ejecutá manualmente <code>docs/sql/2026-campamento-fondos-becas-etapa.sql</code> en el
            SQL Editor de <code>camrevoc-campa</code> para habilitar los fondos colectivos de
            donaciones y becas por etapa.
          </p>
        </div>
      )}

      {notice && (
        <div
          role={notice.tipo === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-2xl border p-3.5 text-xs font-semibold ${
            notice.tipo === "error"
              ? "border-rose-300 bg-rose-50 text-rose-900"
              : "border-emerald-300 bg-emerald-50 text-emerald-900"
          }`}
        >
          <div className="flex items-center gap-2">
            {notice.tipo === "error" ? (
              <AlertCircle className="h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            )}
            <span>{notice.mensaje}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-bold opacity-60 hover:opacity-100 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Cabecera de resumen y acciones rápidas */}
      <div className="flex flex-col gap-3 rounded-2xl border border-indigo-200 bg-indigo-50/60 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-indigo-900">
            <HeartHandshake className="h-5 w-5 text-indigo-700" />
            <h2 className="text-sm font-black uppercase tracking-wider">
              Fondo Colectivo de Donaciones y Becas por Etapa
            </h2>
          </div>
          <p className="mt-1 text-xs text-indigo-800">
            Saldo disponible global sin asignar:{" "}
            <strong className="text-base font-black text-indigo-950">
              {formatPrecio(saldoDisponibleTotalGlobal)}
            </strong>{" "}
            · Totalmente separado de los saldos individuales (Ravioles).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={migracionPendiente || Boolean(errorCarga)}
            onClick={() => {
              setDonError(null);
              setDonIdemKey(generarClaveIdempotencia("fondo-manual"));
              setMostrarDonacion(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-700 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-indigo-800 cursor-pointer disabled:opacity-50"
          >
            <PlusCircle className="h-4 w-4" />
            Cargar donación manual
          </button>

          <button
            type="button"
            disabled={migracionPendiente || Boolean(errorCarga) || etapasConSaldo.length === 0}
            onClick={() => {
              setAsigError(null);
              setAsigMontos({});
              setAsigBusqueda("");
              setAsigConfirmado(false);
              setAsigIdemKey(generarClaveIdempotencia("beca-lote"));
              setAsigEtapa(etapasConSaldo[0]?.etapa || "");
              setMostrarAsignar(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-800 cursor-pointer disabled:opacity-50"
          >
            <Gift className="h-4 w-4" />
            Asignar becas
          </button>

          <button
            type="button"
            disabled={migracionPendiente || Boolean(errorCarga) || etapasConSaldo.length === 0}
            onClick={() => {
              setTrError(null);
              setTrIdemKey(generarClaveIdempotencia("fondo-transf"));
              const origenDefault = etapasConSaldo[0]?.etapa || "";
              const destinoDefault =
                resumenesPorEtapa.find((r) => r.etapa !== origenDefault)?.etapa || "";
              setTrOrigen(origenDefault);
              setTrDestino(destinoDefault);
              setMostrarTransferir(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300 bg-white px-3.5 py-2 text-xs font-bold text-indigo-800 hover:bg-indigo-50 cursor-pointer disabled:opacity-50"
          >
            <ArrowLeftRight className="h-4 w-4" />
            Transferir entre etapas
          </button>
        </div>
      </div>

      {/* Tarjetas de saldo por etapa (1ra a 7ma) */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {resumenesPorEtapa.map((r) => {
          const conSaldo = r.saldoDisponible > 0;
          return (
            <div
              key={r.etapa}
              className={`rounded-2xl border p-3.5 shadow-2xs transition-colors ${
                conSaldo
                  ? "border-emerald-300 bg-emerald-50/70"
                  : "border-slate-200 bg-white"
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-600">
                  {r.nombreEtapa}
                </span>
                {conSaldo && (
                  <span
                    className="h-2 w-2 rounded-full bg-emerald-500"
                    title="Con saldo disponible"
                  />
                )}
              </div>
              <p
                className={`mt-1.5 text-lg font-black ${
                  conSaldo ? "text-emerald-900" : "text-slate-400"
                }`}
              >
                {formatPrecio(r.saldoDisponible)}
              </p>
              <p className="mt-0.5 text-[10px] text-slate-500">
                {r.destino} · {r.cantidadMovimientos} mov.
              </p>
            </div>
          );
        })}
      </div>

      {/* Pagos pendientes con excedente */}
      <section className="rounded-2xl border border-amber-200 bg-white p-4 sm:p-5 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-amber-600" />
            <h3 className="text-xs font-black uppercase tracking-wider text-slate-900">
              Pagos pendientes con excedente ({pagosPendientesConExcedente.length})
            </h3>
          </div>
          <span className="text-[11px] text-slate-500">
            Pagos tradicionales cuyo importe supera la deuda pendiente del participante.
          </span>
        </div>

        {pagosPendientesConExcedente.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-4 text-center text-xs text-slate-500">
            No hay pagos pendientes con excedente para desglosar en este momento.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {pagosPendientesConExcedente.map((p) => (
              <div
                key={p.pagoId}
                className="rounded-2xl border border-amber-200 bg-amber-50/40 p-4 space-y-2.5 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-black text-slate-900 text-sm">
                      {p.inscriptoApellido}, {p.inscriptoNombre}
                    </p>
                    <p className="font-mono text-[11px] text-slate-500">
                      DNI {p.inscriptoDni} · {p.etapa} ({p.destino})
                    </p>
                  </div>
                  <span className="rounded-full bg-amber-100 border border-amber-300 px-2.5 py-0.5 text-[11px] font-black text-amber-900">
                    +{formatPrecio(p.montoExcedenteFondo)} al fondo
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-xl border border-amber-200/80 bg-white p-2.5 text-center">
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-400">
                      Pago informado
                    </span>
                    <span className="font-black text-slate-900">{formatPrecio(p.montoPago)}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-emerald-700">
                      Aplica cuota
                    </span>
                    <span className="font-black text-emerald-700">
                      {formatPrecio(p.montoAplicableCampamento)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-indigo-700">
                      Al fondo etapa
                    </span>
                    <span className="font-black text-indigo-800">
                      {formatPrecio(p.montoExcedenteFondo)}
                    </span>
                  </div>
                </div>

                {p.deudaActual === 0 && (
                  <p className="rounded-lg bg-indigo-50 border border-indigo-200 px-2.5 py-1.5 text-[11px] font-semibold text-indigo-900">
                    Cuota ya cubierta al 100%: el importe completo se derivará al fondo de {p.etapa}.
                  </p>
                )}

                {p.observaciones && (
                  <p className="italic text-[11px] text-slate-600 bg-white/80 rounded-lg p-2">
                    &ldquo;{p.observaciones}&rdquo;
                  </p>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setExcError(null);
                      setExcDonante("");
                      setExcNota("");
                      setExcedenteTarget(p);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-700 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-800 cursor-pointer shadow-xs"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Aprobar y enviar excedente al fondo
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Historial auditable de movimientos */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="text-xs font-black uppercase tracking-wider text-slate-900">
            Historial auditable de movimientos ({movimientosFiltrados.length})
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={filtroEtapa}
              onChange={(e) => setFiltroEtapa(e.target.value)}
              className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700"
            >
              <option value="TODAS">Todas las etapas</option>
              {resumenesPorEtapa.map((r) => (
                <option key={r.etapa} value={r.etapa}>
                  {r.nombreEtapa}
                </option>
              ))}
            </select>

            <select
              value={filtroCategoria}
              onChange={(e) => setFiltroCategoria(e.target.value)}
              className="rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700"
            >
              <option value="TODAS">Todas las categorías</option>
              {(Object.keys(CATEGORIA_LABELS) as CategoriaMovimientoFondoEtapa[]).map((cat) => (
                <option key={cat} value={cat}>
                  {CATEGORIA_LABELS[cat]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {movimientosFiltrados.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-8 text-center text-xs text-slate-500">
            No hay movimientos registrados para los filtros seleccionados.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-700">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-3 py-2.5">Fecha</th>
                  <th className="px-3 py-2.5">Etapa</th>
                  <th className="px-3 py-2.5">Categoría / Detalle</th>
                  <th className="px-3 py-2.5">Donante / Nota privada</th>
                  <th className="px-3 py-2.5 text-right">Monto</th>
                  <th className="px-3 py-2.5 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {movimientosFiltrados.map((m) => {
                  const esIngreso = m.tipo === "INGRESO";
                  const puedeRevertirBeca =
                    m.categoria === "ASIGNACION_BECA" &&
                    !m.yaRevertido &&
                    m.inscriptoEstado !== "BAJA";

                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5 whitespace-nowrap text-[11px] text-slate-500">
                        {fmtFecha.format(new Date(m.created_at))}
                        <div className="text-[10px] text-slate-400">{m.responsable}</div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-bold text-slate-800">
                        Etapa {m.etapa}
                        {m.etapa_contraparte && (
                          <div className="text-[10px] font-normal text-slate-500">
                            {esIngreso ? `← Etapa ${m.etapa_contraparte}` : `→ Etapa ${m.etapa_contraparte}`}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase ${
                              esIngreso
                                ? "bg-emerald-100 text-emerald-800"
                                : "bg-indigo-100 text-indigo-800"
                            }`}
                          >
                            {CATEGORIA_LABELS[m.categoria]}
                          </span>
                          {m.yaRevertido && (
                            <span className="rounded-md bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                              REVERTIDO
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-slate-800">{m.concepto}</p>
                        {m.inscriptoNombreCompleto && (
                          <p className="text-[11px] text-slate-500">
                            Participante: <strong>{m.inscriptoNombreCompleto}</strong>{" "}
                            {m.inscriptoDni ? `(DNI ${m.inscriptoDni})` : ""}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-[11px] text-slate-600 max-w-xs">
                        {m.donante_privado && (
                          <div>
                            <strong>Donante:</strong> {m.donante_privado}
                          </div>
                        )}
                        {m.nota_interna && (
                          <div className="italic text-slate-500">&ldquo;{m.nota_interna}&rdquo;</div>
                        )}
                        {!m.donante_privado && !m.nota_interna && (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td
                        className={`px-3 py-2.5 text-right whitespace-nowrap font-black ${
                          esIngreso ? "text-emerald-700" : "text-rose-700"
                        }`}
                      >
                        {esIngreso ? "+" : "-"}
                        {formatPrecio(m.monto)}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {m.tieneComprobanteConsultable && (
                            <button
                              type="button"
                              disabled={abriendoCompId === m.id}
                              onClick={() => handleVerComprobante(m.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-50 cursor-pointer disabled:opacity-50"
                            >
                              {abriendoCompId === m.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <FileText className="h-3 w-3" />
                              )}
                              <span>Comprobante</span>
                              <ExternalLink className="h-2.5 w-2.5 text-slate-400" />
                            </button>
                          )}
                          {puedeRevertirBeca && (
                            <button
                              type="button"
                              onClick={() => {
                                setRevError(null);
                                setRevMotivo("");
                                setRevTarget(m);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-bold text-rose-800 hover:bg-rose-100 cursor-pointer"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Revertir beca
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── MODAL 1: Cargar donación manual ── */}
      {mostrarDonacion && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !donSubiendo) setMostrarDonacion(false);
          }}
        >
          <form
            onSubmit={handleSubmitDonacion}
            className="w-full max-w-lg rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto"
          >
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-black text-slate-900">
                  Cargar donación manual al fondo de etapa
                </h3>
                <p className="text-[11px] text-slate-500">
                  Los datos del donante y el comprobante son estrictamente privados de Tesorería.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMostrarDonacion(false)}
                disabled={donSubiendo}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {donError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800">
                {donError}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Etapa destino *</label>
                <select
                  value={donEtapa}
                  onChange={(e) => setDonEtapa(e.target.value)}
                  disabled={donSubiendo}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-900"
                >
                  {resumenesPorEtapa.map((r) => (
                    <option key={r.etapa} value={r.etapa}>
                      {r.nombreEtapa} ({r.destino})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">Monto entero ($) *</label>
                <input
                  type="number"
                  min={1}
                  max={100000000}
                  step={1}
                  required
                  value={donMonto}
                  onChange={(e) => setDonMonto(e.target.value)}
                  disabled={donSubiendo}
                  placeholder="Ej: 100000"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-bold text-slate-900"
                />
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Concepto *</label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={240}
                  value={donConcepto}
                  onChange={(e) => setDonConcepto(e.target.value)}
                  disabled={donSubiendo}
                  placeholder="Ej: Aporte solidario para becas de la etapa"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-slate-700">
                    Donante privado (opcional)
                  </label>
                  <input
                    type="text"
                    maxLength={160}
                    value={donDonante}
                    onChange={(e) => setDonDonante(e.target.value)}
                    disabled={donSubiendo}
                    placeholder="Solo visible en Tesorería"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={donResponsable}
                    onChange={(e) => setDonResponsable(e.target.value)}
                    disabled={donSubiendo}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Nota / referencia interna (opcional)
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={donNota}
                  onChange={(e) => setDonNota(e.target.value)}
                  disabled={donSubiendo}
                  placeholder="Referencia bancaria o aclaración privada de Tesorería..."
                  className="w-full rounded-xl border border-slate-300 p-2.5 text-xs text-slate-900 resize-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Comprobante privado (opcional · JPG, PNG, WEBP o PDF ≤ 10 MB)
                </label>
                <div className="flex items-center gap-2">
                  <input
                    ref={donFileRef}
                    type="file"
                    accept={ACCEPT_COMPROBANTE}
                    disabled={donSubiendo}
                    onChange={(e) => setDonArchivo(e.target.files?.[0] || null)}
                    className="block w-full text-xs text-slate-600 file:mr-2 file:rounded-lg file:border-0 file:bg-indigo-50 file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-indigo-800 hover:file:bg-indigo-100"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setMostrarDonacion(false)}
                disabled={donSubiendo}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={donSubiendo}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-700 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-800 cursor-pointer disabled:opacity-50"
              >
                {donSubiendo ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Guardando…
                  </>
                ) : (
                  <>
                    <Upload className="h-3.5 w-3.5" />
                    Registrar donación
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── MODAL 2: Confirmar aprobación con desglose de excedente ── */}
      {excedenteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isPending) setExcedenteTarget(null);
          }}
        >
          <form
            onSubmit={handleConfirmarExcedente}
            className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-black text-slate-900">
                  Aprobar y desglosar excedente
                </h3>
                <p className="text-xs text-slate-500">
                  {excedenteTarget.inscriptoApellido}, {excedenteTarget.inscriptoNombre} ·{" "}
                  {excedenteTarget.etapa}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExcedenteTarget(null)}
                disabled={isPending}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-2xl border border-indigo-200 bg-indigo-50/60 p-3.5 text-xs space-y-1">
              <p>
                Monto del comprobante:{" "}
                <strong>{formatPrecio(excedenteTarget.montoPago)}</strong>
              </p>
              <p>
                Se aplica a la cuota del participante:{" "}
                <strong className="text-emerald-800">
                  {formatPrecio(excedenteTarget.montoAplicableCampamento)}
                </strong>
              </p>
              <p>
                Se acredita al fondo de {excedenteTarget.etapa}:{" "}
                <strong className="text-indigo-900">
                  {formatPrecio(excedenteTarget.montoExcedenteFondo)}
                </strong>
              </p>
              {excedenteTarget.deudaActual === 0 && (
                <p className="pt-1 text-[11px] font-semibold text-indigo-900">
                  Como la deuda actual es $0, el pago original quedará marcado como REVERTIDO y el
                  100% ingresará al fondo de etapa.
                </p>
              )}
            </div>

            {excError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800">
                {excError}
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={excResponsable}
                  onChange={(e) => setExcResponsable(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Donante privado (opcional · solo Tesorería)
                </label>
                <input
                  type="text"
                  maxLength={160}
                  value={excDonante}
                  onChange={(e) => setExcDonante(e.target.value)}
                  disabled={isPending}
                  placeholder="No se copiará en el pago ni lo verá la familia"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Nota interna (opcional · solo Tesorería)
                </label>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={excNota}
                  onChange={(e) => setExcNota(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 p-2.5 text-xs text-slate-900 resize-none"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setExcedenteTarget(null)}
                disabled={isPending}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isPending}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-700 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-800 cursor-pointer disabled:opacity-50"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                Confirmar desglose atómico
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── MODAL 3: Asignar becas a crvquistas activos de una etapa ── */}
      {mostrarAsignar && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isPending) setMostrarAsignar(false);
          }}
        >
          <form
            onSubmit={handleSubmitAsignar}
            className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-3xl border border-slate-200 bg-white shadow-2xl"
          >
            <div className="flex items-start justify-between border-b border-slate-100 p-5">
              <div>
                <h3 className="text-base font-black text-slate-900">
                  Asignar becas desde Fondo de Etapa
                </h3>
                <p className="text-[11px] text-slate-500">
                  Destinatarios elegibles: CRVQUISTAS activos de la etapa con deuda pendiente &gt; $0.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMostrarAsignar(false)}
                disabled={isPending}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="overflow-y-auto p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-bold text-slate-700">Etapa del fondo *</label>
                  <select
                    value={asigEtapa}
                    onChange={(e) => {
                      setAsigEtapa(e.target.value);
                      setAsigMontos({});
                      setAsigConfirmado(false);
                    }}
                    disabled={isPending}
                    className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-900"
                  >
                    {etapasConSaldo.map((r) => (
                      <option key={r.etapa} value={r.etapa}>
                        {r.nombreEtapa} — Disponible: {formatPrecio(r.saldoDisponible)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={asigResponsable}
                    onChange={(e) => setAsigResponsable(e.target.value)}
                    disabled={isPending}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                  />
                </div>
              </div>

              {resumenAsigEtapa && (
                <div className="grid grid-cols-3 gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3 text-center">
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-emerald-800">
                      Disponible fondo
                    </span>
                    <span className="text-sm font-black text-emerald-950">
                      {formatPrecio(resumenAsigEtapa.saldoDisponible)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-600">
                      Total a asignar
                    </span>
                    <span
                      className={`text-sm font-black ${
                        totalAsignacionActual > resumenAsigEtapa.saldoDisponible
                          ? "text-rose-700"
                          : "text-slate-900"
                      }`}
                    >
                      {formatPrecio(totalAsignacionActual)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] font-bold uppercase text-slate-600">
                      Restante fondo
                    </span>
                    <span className="text-sm font-black text-indigo-800">
                      {formatPrecio(
                        Math.max(0, resumenAsigEtapa.saldoDisponible - totalAsignacionActual),
                      )}
                    </span>
                  </div>
                </div>
              )}

              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={asigBusqueda}
                  onChange={(e) => setAsigBusqueda(e.target.value)}
                  placeholder="Filtrar crvquistas de la etapa por apellido, nombre o DNI..."
                  className="w-full rounded-xl border border-slate-300 py-2 pl-8 pr-3 text-xs text-slate-900"
                />
              </div>

              {crvquistasElegibles.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-slate-500">
                  No hay crvquistas activos con deuda pendiente en esta etapa.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 max-h-60 overflow-y-auto">
                  {crvquistasElegibles.map((ins) => {
                    const val = asigMontos[ins.id] || "";
                    const num = Number(val) || 0;
                    const excede = num > ins.saldoRestante;
                    return (
                      <div
                        key={ins.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                      >
                        <div>
                          <div className="font-bold text-slate-900">
                            {ins.apellido}, {ins.nombre}
                            {ins.dificultad_pago && (
                              <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                                Dificultad
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            DNI {ins.dni} · Deuda actual:{" "}
                            <strong className="text-amber-800">
                              {formatPrecio(ins.saldoRestante)}
                            </strong>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            max={ins.saldoRestante}
                            step={1}
                            placeholder="$ 0"
                            value={val}
                            onChange={(e) =>
                              setAsigMontos((prev) => ({ ...prev, [ins.id]: e.target.value }))
                            }
                            disabled={isPending}
                            className={`w-28 rounded-lg border px-2.5 py-1.5 text-right font-bold ${
                              excede
                                ? "border-rose-400 bg-rose-50 text-rose-800"
                                : "border-slate-300 bg-white text-slate-900"
                            }`}
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setAsigMontos((prev) => ({
                                ...prev,
                                [ins.id]: String(Math.trunc(ins.saldoRestante)),
                              }))
                            }
                            className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[10px] font-bold text-slate-600 hover:bg-slate-100 cursor-pointer"
                            title="Asignar la totalidad de su deuda"
                          >
                            Máx.
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div>
                <label className="mb-1 block font-bold text-slate-700">
                  Nota interna (opcional · solo Tesorería)
                </label>
                <input
                  type="text"
                  maxLength={500}
                  value={asigNota}
                  onChange={(e) => setAsigNota(e.target.value)}
                  disabled={isPending}
                  placeholder="Las familias verán únicamente 'Beca / Fondo de etapa'"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900"
                />
              </div>

              <label className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={asigConfirmado}
                  onChange={(e) => setAsigConfirmado(e.target.checked)}
                  disabled={isPending}
                  className="mt-0.5 h-4 w-4 accent-emerald-700"
                />
                <span className="font-semibold text-emerald-950">
                  Confirmo asignar {asignacionesSeleccionadas.length} beca(s) por un total de{" "}
                  <strong>{formatPrecio(totalAsignacionActual)}</strong> desde{" "}
                  {resumenAsigEtapa?.nombreEtapa}.
                </span>
              </label>

              {asigError && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">
                  {asigError}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-100 p-4">
              <button
                type="button"
                onClick={() => setMostrarAsignar(false)}
                disabled={isPending}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isPending || !asigConfirmado || asignacionesSeleccionadas.length === 0}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-800 cursor-pointer disabled:opacity-50"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Gift className="h-3.5 w-3.5" />}
                Confirmar asignación
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── MODAL 4: Transferir entre etapas ── */}
      {mostrarTransferir && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isPending) setMostrarTransferir(false);
          }}
        >
          <form
            onSubmit={handleSubmitTransferir}
            className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4 text-xs"
          >
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-black text-slate-900">
                Transferir sobrante entre etapas
              </h3>
              <button
                type="button"
                onClick={() => setMostrarTransferir(false)}
                disabled={isPending}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {trError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">
                {trError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Etapa origen *</label>
                <select
                  value={trOrigen}
                  onChange={(e) => setTrOrigen(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 font-semibold"
                >
                  {etapasConSaldo.map((r) => (
                    <option key={r.etapa} value={r.etapa}>
                      {r.nombreEtapa} ({formatPrecio(r.saldoDisponible)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">Etapa destino *</label>
                <select
                  value={trDestino}
                  onChange={(e) => setTrDestino(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2 font-semibold"
                >
                  {resumenesPorEtapa
                    .filter((r) => r.etapa !== trOrigen)
                    .map((r) => (
                      <option key={r.etapa} value={r.etapa}>
                        {r.nombreEtapa}
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block font-bold text-slate-700">Monto ($) *</label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  required
                  value={trMonto}
                  onChange={(e) => setTrMonto(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 font-bold"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={trResponsable}
                  onChange={(e) => setTrResponsable(e.target.value)}
                  disabled={isPending}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block font-bold text-slate-700">Concepto *</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={240}
                value={trConcepto}
                onChange={(e) => setTrConcepto(e.target.value)}
                disabled={isPending}
                placeholder="Ej: Redistribución de sobrante para becas"
                className="w-full rounded-xl border border-slate-300 px-3 py-2"
              />
            </div>

            <div>
              <label className="mb-1 block font-bold text-slate-700">Nota interna (opcional)</label>
              <input
                type="text"
                maxLength={500}
                value={trNota}
                onChange={(e) => setTrNota(e.target.value)}
                disabled={isPending}
                className="w-full rounded-xl border border-slate-300 px-3 py-2"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setMostrarTransferir(false)}
                disabled={isPending}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isPending}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-700 px-4 py-2 font-bold text-white hover:bg-indigo-800 cursor-pointer disabled:opacity-50"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                Transferir
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── MODAL 5: Revertir asignación de beca ── */}
      {revTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isPending) setRevTarget(null);
          }}
        >
          <form
            onSubmit={handleConfirmarReversion}
            className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4 text-xs"
          >
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-black text-rose-900">
                  Revertir asignación de beca
                </h3>
                <p className="text-slate-500">
                  {revTarget.inscriptoNombreCompleto} · {formatPrecio(revTarget.monto)} (Etapa{" "}
                  {revTarget.etapa})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRevTarget(null)}
                disabled={isPending}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-100 text-slate-500 hover:bg-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950">
              El pago de beca quedará marcado como <strong>REVERTIDO</strong> (sin borrado físico) y
              los <strong>{formatPrecio(revTarget.monto)}</strong> retornarán al fondo de la Etapa{" "}
              {revTarget.etapa}.
            </p>

            {revError && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">
                {revError}
              </div>
            )}

            <div>
              <label className="mb-1 block font-bold text-slate-700">Motivo obligatorio *</label>
              <textarea
                required
                minLength={3}
                maxLength={180}
                rows={2}
                value={revMotivo}
                onChange={(e) => setRevMotivo(e.target.value)}
                disabled={isPending}
                placeholder="Ej: Asignada por error a otro participante"
                className="w-full rounded-xl border border-slate-300 p-2.5 text-slate-900 resize-none"
              />
            </div>

            <div>
              <label className="mb-1 block font-bold text-slate-700">Responsable *</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={revResponsable}
                onChange={(e) => setRevResponsable(e.target.value)}
                disabled={isPending}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-900"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setRevTarget(null)}
                disabled={isPending}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isPending || revMotivo.trim().length < 3}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-700 px-4 py-2 font-bold text-white hover:bg-rose-800 cursor-pointer disabled:opacity-50"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                Confirmar reversión
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
