"use client";

import { useRef, useState, useTransition } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  FileText,
  Loader2,
  Minus,
  Plus,
  Search,
  ShieldCheck,
  Upload,
  UserCheck,
  UserX,
} from "lucide-react";
import {
  CREDITO_CAJA_RAVIOLES,
  DATOS_PAGO_RAVIOLES,
  ENTREGA_RAVIOLES_LABEL,
  ETAPAS_RAVIOLES,
  MAX_CAJAS_POR_SABOR,
  PRECIO_CAJA_RAVIOLES,
  PRODUCTO_RAVIOLES,
  formatPrecioRavioles,
} from "@/config/ravioles";
import {
  buscarAnimadorRaviolesPorDni,
  cancelarSubidaComprobanteRavioles,
  confirmarPedidoRavioles,
  prepararSubidaComprobanteRavioles,
} from "@/app/ravioles/actions/public-actions";
import type { AnimadorPadronPublicoDTO, IdentidadEstadoRavioles } from "@/types/ravioles";

type PasoFormulario = "DNI" | "PEDIDO" | "RESUMEN" | "EXITO";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTS = [".jpg", ".jpeg", ".png", ".webp", ".pdf"];

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function calcularMetaArchivoCliente(
  file: File,
): Promise<{ sha256: string; cabeceraHex: string }> {
  const ab = await file.arrayBuffer();
  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", ab);
  const headerSlice = new Uint8Array(ab.slice(0, Math.min(16, ab.byteLength)));
  return {
    sha256: bytesToHex(new Uint8Array(digestBuffer)),
    cabeceraHex: bytesToHex(headerSlice),
  };
}

export default function RaviolesOrderForm() {
  const [paso, setPaso] = useState<PasoFormulario>("DNI");
  const [dniInput, setDniInput] = useState("");
  const [animador, setAnimador] = useState<AnimadorPadronPublicoDTO | null>(null);
  const [identidadConfirmada, setIdentidadConfirmada] = useState(false);

  // Campos manuales cuando el DNI no figura en padrón (y etapa opcional)
  const [apellidoManual, setApellidoManual] = useState("");
  const [nombreManual, setNombreManual] = useState("");
  const [etapaSeleccionada, setEtapaSeleccionada] = useState("");

  // Cantidades
  const [cajasPollo, setCajasPollo] = useState(0);
  const [cajasVerdura, setCajasVerdura] = useState(0);

  // Comprobante
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [archivo, setArchivo] = useState<File | null>(null);

  // Confirmación final y UI
  const [confirmacionFinal, setConfirmacionFinal] = useState(false);
  const [copiadoCampo, setCopiadoCampo] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [estadoEnvio, setEstadoEnvio] = useState<string | null>(null);

  // Resultado exitoso
  const [resultadoExito, setResultadoExito] = useState<{
    codigoCorto: string;
    importeTotal: number;
    creditoTotal: number;
    cajasPollo: number;
    cajasVerdura: number;
    identidadEstado: IdentidadEstadoRavioles;
    yaRegistrado: boolean;
  } | null>(null);

  const [isBuscando, startBuscando] = useTransition();
  const [isEnviando, setIsEnviando] = useState(false);

  const totalCajas = cajasPollo + cajasVerdura;
  const importeTotal = totalCajas * PRECIO_CAJA_RAVIOLES;
  const creditoEstimado = totalCajas * CREDITO_CAJA_RAVIOLES;

  const nombreMostrado = animador?.encontrado
    ? `${animador.nombre} ${animador.apellido}`
    : `${nombreManual.trim()} ${apellidoManual.trim()}`.trim();

  const etapaMostrada = animador?.encontrado
    ? animador.etapa || "Sin etapa asignada"
    : etapaSeleccionada || "Sin etapa informada";

  const copiarAlPortapapeles = async (valor: string, campo: string) => {
    try {
      await navigator.clipboard.writeText(valor);
      setCopiadoCampo(campo);
      setTimeout(() => setCopiadoCampo(null), 2000);
    } catch {
      // Fallback silencioso si el navegador bloquea clipboard
    }
  };

  const handleBuscarDni = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setAnimador(null);
    setIdentidadConfirmada(false);

    const limpio = dniInput.replace(/\D/g, "");
    if (limpio.length < 7 || limpio.length > 9) {
      setErrorMsg("Ingresá un DNI válido de entre 7 y 9 dígitos (sin puntos).");
      return;
    }

    startBuscando(async () => {
      const res = await buscarAnimadorRaviolesPorDni(limpio);
      if (!res.ok || !res.animador) {
        setErrorMsg(res.error || "No se pudo consultar el DNI. Intentá nuevamente.");
        return;
      }
      setAnimador(res.animador);
      if (res.animador.encontrado) {
        setEtapaSeleccionada(res.animador.etapa || "");
      } else {
        setApellidoManual("");
        setNombreManual("");
        setEtapaSeleccionada("");
      }
    });
  };

  const handleReiniciarIdentidad = () => {
    setAnimador(null);
    setIdentidadConfirmada(false);
    setApellidoManual("");
    setNombreManual("");
    setEtapaSeleccionada("");
    setErrorMsg(null);
    setPaso("DNI");
  };

  const handleConfirmarIdentidadYContinuar = () => {
    setErrorMsg(null);
    if (!animador) return;

    if (!animador.encontrado) {
      if (nombreManual.trim().length < 2 || apellidoManual.trim().length < 2) {
        setErrorMsg("Ingresá tu nombre y apellido completos para continuar.");
        return;
      }
    }

    setIdentidadConfirmada(true);
    setPaso("PEDIDO");
  };

  const handleSeleccionArchivo = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMsg(null);
    const file = e.target.files?.[0] || null;
    if (!file) {
      setArchivo(null);
      return;
    }
    const lowerName = file.name.toLowerCase();
    const extOk = ALLOWED_EXTS.some((ext) => lowerName.endsWith(ext));
    if (!extOk) {
      setErrorMsg("Formato no permitido. Adjuntá una imagen (JPG, PNG, WEBP) o un PDF.");
      setArchivo(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setErrorMsg("El comprobante supera el límite máximo de 10 MB.");
      setArchivo(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setArchivo(file);
  };

  const ajustarCantidad = (
    setter: React.Dispatch<React.SetStateAction<number>>,
    actual: number,
    delta: number,
  ) => {
    const next = Math.max(0, Math.min(MAX_CAJAS_POR_SABOR, actual + delta));
    setter(next);
  };

  const handlePasarAResumen = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (totalCajas < 1) {
      setErrorMsg("Debés seleccionar al menos 1 caja (de pollo, de verdura o combinadas).");
      return;
    }
    if (!archivo) {
      setErrorMsg("Debés adjuntar el comprobante de transferencia para continuar.");
      return;
    }
    setConfirmacionFinal(false);
    setPaso("RESUMEN");
  };

  const handleEnviarPedido = async () => {
    if (!animador || !archivo || isEnviando) return;
    setErrorMsg(null);

    if (!confirmacionFinal) {
      setErrorMsg("Marcá la casilla de confirmación final para enviar tu pedido.");
      return;
    }

    setIsEnviando(true);
    let uploadAuthTokenActual: string | null = null;

    try {
      setEstadoEnvio("Verificando archivo de comprobante...");
      const fileMeta = await calcularMetaArchivoCliente(archivo);

      setEstadoEnvio("Autorizando subida privada...");
      const prepRes = await prepararSubidaComprobanteRavioles({
        dni: animador.dni,
        identityToken: animador.identityToken,
        identidadConfirmada,
        apellido: animador.encontrado ? undefined : apellidoManual.trim(),
        nombre: animador.encontrado ? undefined : nombreManual.trim(),
        etapa: animador.encontrado ? undefined : etapaSeleccionada.trim() || null,
        cajasPollo,
        cajasVerdura,
        archivo: {
          nombre: archivo.name,
          tipoDeclarado: archivo.type || null,
          tamanoBytes: archivo.size,
          sha256: fileMeta.sha256,
          cabeceraHex: fileMeta.cabeceraHex,
        },
      });

      if (!prepRes.ok) {
        setErrorMsg(prepRes.error || "No se pudo preparar el envío del pedido.");
        return;
      }

      // Idempotencia: si ya estaba registrado exactamente el mismo envío
      if (prepRes.yaRegistrado && prepRes.codigoCorto && prepRes.resumenServidor) {
        setResultadoExito({
          codigoCorto: prepRes.codigoCorto,
          importeTotal: prepRes.resumenServidor.importeTotal,
          creditoTotal: prepRes.resumenServidor.creditoTotal,
          cajasPollo,
          cajasVerdura,
          identidadEstado: animador.encontrado ? "COINCIDENCIA_DECLARADA" : "NO_ENCONTRADA",
          yaRegistrado: true,
        });
        setPaso("EXITO");
        return;
      }

      if (!prepRes.signedUploadUrl || !prepRes.uploadAuthToken || !prepRes.contentType) {
        setErrorMsg("Respuesta incompleta al preparar la subida del comprobante.");
        return;
      }

      uploadAuthTokenActual = prepRes.uploadAuthToken;

      setEstadoEnvio("Subiendo comprobante de forma privada...");
      const putResp = await fetch(prepRes.signedUploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": prepRes.contentType,
          "x-upsert": "false",
        },
        body: archivo,
      });

      if (!putResp.ok) {
        await cancelarSubidaComprobanteRavioles(uploadAuthTokenActual);
        setErrorMsg(
          "No se pudo subir el comprobante al almacenamiento privado. Verificá tu conexión e intentá nuevamente.",
        );
        return;
      }

      setEstadoEnvio("Confirmando y registrando pedido...");
      const confirmRes = await confirmarPedidoRavioles(uploadAuthTokenActual);
      if (!confirmRes.ok || !confirmRes.codigoCorto) {
        setErrorMsg(confirmRes.error || "No se pudo confirmar el pedido.");
        return;
      }

      setResultadoExito({
        codigoCorto: confirmRes.codigoCorto,
        importeTotal: confirmRes.importeTotal ?? importeTotal,
        creditoTotal: confirmRes.creditoTotal ?? creditoEstimado,
        cajasPollo,
        cajasVerdura,
        identidadEstado: confirmRes.identidadEstado ?? "NO_ENCONTRADA",
        yaRegistrado: Boolean(confirmRes.alreadyExisted),
      });
      setPaso("EXITO");
    } catch {
      if (uploadAuthTokenActual) {
        await cancelarSubidaComprobanteRavioles(uploadAuthTokenActual).catch(() => undefined);
      }
      setErrorMsg("Ocurrió un error de conexión al enviar el pedido. Intentá nuevamente.");
    } finally {
      setIsEnviando(false);
      setEstadoEnvio(null);
    }
  };

  const handleNuevoPedido = () => {
    setPaso("DNI");
    setDniInput("");
    setAnimador(null);
    setIdentidadConfirmada(false);
    setApellidoManual("");
    setNombreManual("");
    setEtapaSeleccionada("");
    setCajasPollo(0);
    setCajasVerdura(0);
    setArchivo(null);
    setConfirmacionFinal(false);
    setResultadoExito(null);
    setErrorMsg(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-md shadow-slate-200/40 sm:p-6">
      {/* Indicador de pasos */}
      {paso !== "EXITO" && (
        <div className="mb-6 flex items-center justify-between gap-2 border-b border-slate-100 pb-4 text-xs font-semibold">
          {[
            { id: "DNI", label: "1. Identidad" },
            { id: "PEDIDO", label: "2. Cajas y Pago" },
            { id: "RESUMEN", label: "3. Confirmar" },
          ].map((step) => {
            const activo = paso === step.id;
            const completado =
              (step.id === "DNI" && (paso === "PEDIDO" || paso === "RESUMEN")) ||
              (step.id === "PEDIDO" && paso === "RESUMEN");
            return (
              <div
                key={step.id}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-center ${
                  activo
                    ? "bg-amber-100 text-amber-900"
                    : completado
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-50 text-slate-400"
                }`}
              >
                {completado && <Check className="h-3.5 w-3.5" />}
                <span>{step.label}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* Alerta de error */}
      {errorMsg && (
        <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-800">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <p>{errorMsg}</p>
        </div>
      )}

      {/* ─── PASO 1: IDENTIDAD POR DNI ─── */}
      {paso === "DNI" && (
        <div className="space-y-5">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Identificación del animador</h2>
            <p className="mt-1 text-sm text-slate-600">
              Ingresá tu DNI para buscar tus datos en el padrón de CamReVoc y vincular tu saldo a
              favor.
            </p>
          </div>

          <form onSubmit={handleBuscarDni} className="flex flex-col gap-3 sm:flex-row">
            <div className="flex-1">
              <label htmlFor="ravioles-dni" className="sr-only">
                DNI del animador
              </label>
              <input
                id="ravioles-dni"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                placeholder="Ej: 41234567 (sin puntos)"
                value={dniInput}
                onChange={(e) => setDniInput(e.target.value.replace(/[^0-9.\s-]/g, ""))}
                disabled={isBuscando}
                className="w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-base text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-200"
              />
            </div>
            <button
              type="submit"
              disabled={isBuscando}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber-600 px-5 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:opacity-60"
            >
              {isBuscando ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Buscando...
                </>
              ) : (
                <>
                  <Search className="h-4 w-4" />
                  Consultar DNI
                </>
              )}
            </button>
          </form>

          {/* Resultado encontrado en padrón -> Confirmación explícita obligatoria */}
          {animador && animador.encontrado && (
            <div className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
                  <UserCheck className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">
                    Coincidencia encontrada en el padrón
                  </p>
                  <p className="mt-0.5 text-lg font-extrabold text-slate-900">
                    {animador.nombre} {animador.apellido}
                  </p>
                  <p className="text-xs text-slate-600">
                    DNI: <strong>{animador.dni}</strong> · Etapa:{" "}
                    <strong>{animador.etapa || "Sin etapa asignada"}</strong>
                  </p>
                </div>
              </div>

              <p className="text-xs text-slate-600">
                Verificá que el nombre mostrado corresponda a tu persona antes de continuar. El
                crédito solo se acreditará cuando administración valide el comprobante.
              </p>

              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  onClick={handleConfirmarIdentidadYContinuar}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-emerald-700"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  Sí, confirmo que soy {animador.nombre}
                </button>
                <button
                  type="button"
                  onClick={handleReiniciarIdentidad}
                  className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                >
                  No soy yo, corregir DNI
                </button>
              </div>
            </div>
          )}

          {/* Resultado NO encontrado en padrón -> Permitir carga para revisión administrativa */}
          {animador && !animador.encontrado && (
            <div className="space-y-4 rounded-2xl border border-amber-300 bg-amber-50/70 p-4">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
                  <UserX className="h-5 w-5" />
                </div>
                <div className="flex-1">
                  <p className="text-sm font-bold text-amber-950">
                    No encontramos el DNI {animador.dni} en el padrón
                  </p>
                  <p className="mt-1 text-xs text-amber-900">
                    Podés enviar igual tu pedido para <strong>revisión administrativa</strong>.
                    Tené en cuenta que <strong>no se acreditará ningún saldo</strong> hasta que
                    administración verifique tu identidad.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="rav-nombre" className="block text-xs font-semibold text-slate-700">
                    Nombre *
                  </label>
                  <input
                    id="rav-nombre"
                    type="text"
                    value={nombreManual}
                    onChange={(e) => setNombreManual(e.target.value)}
                    placeholder="Tu nombre"
                    className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900"
                  />
                </div>
                <div>
                  <label
                    htmlFor="rav-apellido"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Apellido *
                  </label>
                  <input
                    id="rav-apellido"
                    type="text"
                    value={apellidoManual}
                    onChange={(e) => setApellidoManual(e.target.value)}
                    placeholder="Tu apellido"
                    className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="rav-etapa" className="block text-xs font-semibold text-slate-700">
                  Etapa
                </label>
                <select
                  id="rav-etapa"
                  value={etapaSeleccionada}
                  onChange={(e) => setEtapaSeleccionada(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900"
                >
                  <option value="">Seleccioná tu etapa...</option>
                  {ETAPAS_RAVIOLES.map((et) => (
                    <option key={et} value={et}>
                      {et}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="button"
                  onClick={handleConfirmarIdentidadYContinuar}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-3 text-sm font-bold text-white hover:bg-amber-700"
                >
                  Confirmar mis datos y continuar
                  <ArrowRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={handleReiniciarIdentidad}
                  className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Corregir DNI
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── PASO 2: CANTIDADES, DATOS DE PAGO Y COMPROBANTE ─── */}
      {paso === "PEDIDO" && animador && (
        <form onSubmit={handlePasarAResumen} className="space-y-6">
          {/* Resumen de identidad confirmada */}
          <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <div>
              <p className="text-xs font-medium text-slate-500">Animador confirmado</p>
              <p className="text-sm font-bold text-slate-900">
                {nombreMostrado} · DNI {animador.dni}
              </p>
              <p className="text-xs text-slate-500">
                {etapaMostrada}
                {!animador.encontrado && (
                  <span className="ml-1.5 font-semibold text-amber-700">
                    (sujeto a verificación administrativa)
                  </span>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={handleReiniciarIdentidad}
              className="text-xs font-semibold text-amber-700 hover:underline"
            >
              Cambiar
            </button>
          </div>

          {/* Selección de cajas */}
          <div className="space-y-3">
            <h2 className="text-base font-bold text-slate-900">
              Cantidad de cajas ({PRODUCTO_RAVIOLES.marca})
            </h2>
            <p className="text-xs text-slate-500">
              Cada caja trae {PRODUCTO_RAVIOLES.presentacion} y cuesta{" "}
              <strong>{formatPrecioRavioles(PRECIO_CAJA_RAVIOLES)}</strong> (genera{" "}
              <strong>{formatPrecioRavioles(CREDITO_CAJA_RAVIOLES)}</strong> de crédito a tu
              favor).
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {/* Pollo */}
              <div className="rounded-xl border border-slate-200 p-4">
                <p className="text-sm font-bold text-slate-900">Ravioles de Pollo</p>
                <p className="text-xs text-slate-500">Cajas enteras</p>
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Restar caja de pollo"
                    onClick={() => ajustarCantidad(setCajasPollo, cajasPollo, -1)}
                    className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  >
                    <Minus className="h-4 w-4" />
                  </button>
                  <input
                    type="number"
                    min={0}
                    max={MAX_CAJAS_POR_SABOR}
                    step={1}
                    inputMode="numeric"
                    value={cajasPollo}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      setCajasPollo(
                        Number.isNaN(val) ? 0 : Math.max(0, Math.min(MAX_CAJAS_POR_SABOR, val)),
                      );
                    }}
                    className="h-10 w-20 rounded-lg border border-slate-300 text-center text-base font-bold text-slate-900"
                  />
                  <button
                    type="button"
                    aria-label="Sumar caja de pollo"
                    onClick={() => ajustarCantidad(setCajasPollo, cajasPollo, 1)}
                    className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Verdura */}
              <div className="rounded-xl border border-slate-200 p-4">
                <p className="text-sm font-bold text-slate-900">Ravioles de Verdura</p>
                <p className="text-xs text-slate-500">Cajas enteras</p>
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Restar caja de verdura"
                    onClick={() => ajustarCantidad(setCajasVerdura, cajasVerdura, -1)}
                    className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  >
                    <Minus className="h-4 w-4" />
                  </button>
                  <input
                    type="number"
                    min={0}
                    max={MAX_CAJAS_POR_SABOR}
                    step={1}
                    inputMode="numeric"
                    value={cajasVerdura}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      setCajasVerdura(
                        Number.isNaN(val) ? 0 : Math.max(0, Math.min(MAX_CAJAS_POR_SABOR, val)),
                      );
                    }}
                    className="h-10 w-20 rounded-lg border border-slate-300 text-center text-base font-bold text-slate-900"
                  />
                  <button
                    type="button"
                    aria-label="Sumar caja de verdura"
                    onClick={() => ajustarCantidad(setCajasVerdura, cajasVerdura, 1)}
                    className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* Cálculo en vivo */}
            <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-900 p-4 text-white">
              <div>
                <p className="text-[11px] uppercase tracking-wide text-slate-300">Total cajas</p>
                <p className="mt-0.5 text-xl font-extrabold">{totalCajas}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-amber-300">A transferir</p>
                <p className="mt-0.5 text-xl font-extrabold text-amber-300">
                  {formatPrecioRavioles(importeTotal)}
                </p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-emerald-300">Tu crédito</p>
                <p className="mt-0.5 text-xl font-extrabold text-emerald-300">
                  {formatPrecioRavioles(creditoEstimado)}
                </p>
              </div>
            </div>
          </div>

          {/* Datos de transferencia (Personal Pay) */}
          <div className="space-y-3 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4">
            <div className="flex items-center gap-2 text-indigo-900">
              <CreditCard className="h-5 w-5 text-indigo-600" />
              <h3 className="text-sm font-bold">Datos para transferir ({DATOS_PAGO_RAVIOLES.plataforma})</h3>
            </div>
            <p className="text-xs text-slate-600">
              Transferí el importe exacto de{" "}
              <strong className="text-slate-900">{formatPrecioRavioles(importeTotal)}</strong> a la
              siguiente cuenta y luego adjuntá el comprobante:
            </p>
            <div className="space-y-2 text-sm">
              <div className="flex items-center justify-between rounded-xl bg-white px-3.5 py-2.5 shadow-xs">
                <div>
                  <span className="text-[11px] uppercase text-slate-400">Alias</span>
                  <p className="font-mono font-bold text-slate-900">{DATOS_PAGO_RAVIOLES.alias}</p>
                </div>
                <button
                  type="button"
                  onClick={() => copiarAlPortapapeles(DATOS_PAGO_RAVIOLES.alias, "alias")}
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                >
                  {copiadoCampo === "alias" ? (
                    <>
                      <Check className="h-3.5 w-3.5" /> Copiado
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> Copiar
                    </>
                  )}
                </button>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-white px-3.5 py-2.5 shadow-xs">
                <div className="min-w-0">
                  <span className="text-[11px] uppercase text-slate-400">CVU</span>
                  <p className="truncate font-mono text-xs font-bold text-slate-900 sm:text-sm">
                    {DATOS_PAGO_RAVIOLES.cvu}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => copiarAlPortapapeles(DATOS_PAGO_RAVIOLES.cvu, "cvu")}
                  className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                >
                  {copiadoCampo === "cvu" ? (
                    <>
                      <Check className="h-3.5 w-3.5" /> Copiado
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> Copiar
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl bg-white px-3.5 py-2 shadow-xs">
                  <span className="text-[11px] uppercase text-slate-400">Titular</span>
                  <p className="font-bold text-slate-900">{DATOS_PAGO_RAVIOLES.titular}</p>
                </div>
                <div className="rounded-xl bg-white px-3.5 py-2 shadow-xs">
                  <span className="text-[11px] uppercase text-slate-400">Plataforma</span>
                  <p className="font-bold text-slate-900">{DATOS_PAGO_RAVIOLES.plataforma}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Subida de comprobante */}
          <div className="space-y-2">
            <label htmlFor="rav-comprobante" className="block text-sm font-bold text-slate-900">
              Comprobante de transferencia *
            </label>
            <p className="text-xs text-slate-500">
              Adjuntá captura o PDF del comprobante (JPG, PNG, WEBP o PDF · máximo 10 MB). Se guarda
              en almacenamiento privado.
            </p>
            <input
              ref={fileInputRef}
              id="rav-comprobante"
              type="file"
              accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
              onChange={handleSeleccionArchivo}
              className="block w-full rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-700 file:mr-3 file:rounded-lg file:border-0 file:bg-amber-600 file:px-3 file:py-1.5 file:text-xs file:font-bold file:text-white hover:file:bg-amber-700"
            />
            {archivo && (
              <div className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">
                <FileText className="h-4 w-4 shrink-0 text-emerald-600" />
                <span className="truncate">{archivo.name}</span>
                <span className="ml-auto shrink-0 text-emerald-600">
                  {(archivo.size / 1024).toFixed(0)} KB
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row">
            <button
              type="button"
              onClick={() => {
                setErrorMsg(null);
                setPaso("DNI");
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Volver
            </button>
            <button
              type="submit"
              disabled={totalCajas < 1 || !archivo}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-amber-600 px-5 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Revisar resumen antes de enviar
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </form>
      )}

      {/* ─── PASO 3: RESUMEN Y CONFIRMACIÓN FINAL ─── */}
      {paso === "RESUMEN" && animador && archivo && (
        <div className="space-y-5">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Resumen final de tu pedido</h2>
            <p className="mt-1 text-sm text-slate-600">
              Revisá cuidadosamente las cantidades y montos antes de confirmar el envío.
            </p>
          </div>

          <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-slate-50/70 text-sm">
            <div className="flex justify-between px-4 py-3">
              <span className="text-slate-500">Animador</span>
              <span className="text-right font-bold text-slate-900">
                {nombreMostrado} (DNI {animador.dni})
              </span>
            </div>
            <div className="flex justify-between px-4 py-3">
              <span className="text-slate-500">Etapa</span>
              <span className="font-semibold text-slate-800">{etapaMostrada}</span>
            </div>
            <div className="flex justify-between px-4 py-3">
              <span className="text-slate-500">Cajas de ravioles de pollo</span>
              <span className="font-bold text-slate-900">{cajasPollo}</span>
            </div>
            <div className="flex justify-between px-4 py-3">
              <span className="text-slate-500">Cajas de ravioles de verdura</span>
              <span className="font-bold text-slate-900">{cajasVerdura}</span>
            </div>
            <div className="flex justify-between bg-slate-100/80 px-4 py-3">
              <span className="font-semibold text-slate-700">Total de cajas</span>
              <span className="text-base font-extrabold text-slate-900">{totalCajas} cajas</span>
            </div>
            <div className="flex justify-between px-4 py-3">
              <span className="font-semibold text-slate-700">Importe total a transferir</span>
              <span className="text-base font-extrabold text-amber-700">
                {formatPrecioRavioles(importeTotal)}
              </span>
            </div>
            <div className="flex justify-between bg-emerald-50/80 px-4 py-3">
              <span className="font-semibold text-emerald-800">
                Crédito a favor (al aprobarse el pago)
              </span>
              <span className="text-base font-extrabold text-emerald-700">
                {formatPrecioRavioles(creditoEstimado)}
              </span>
            </div>
            <div className="flex justify-between px-4 py-3">
              <span className="text-slate-500">Comprobante adjunto</span>
              <span className="max-w-[220px] truncate font-medium text-slate-800">
                {archivo.name}
              </span>
            </div>
          </div>

          {!animador.encontrado && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <p>
                Tu DNI no estaba en el padrón. El pedido quedará en revisión administrativa y el
                crédito de <strong>{formatPrecioRavioles(creditoEstimado)}</strong> se acreditará
                únicamente una vez verificada tu identidad y aprobado el pago.
              </p>
            </div>
          )}

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white p-3.5 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={confirmacionFinal}
              onChange={(e) => setConfirmacionFinal(e.target.checked)}
              disabled={isEnviando}
              className="mt-1 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-500"
            />
            <span>
              Confirmo que transferí{" "}
              <strong>{formatPrecioRavioles(importeTotal)}</strong> a{" "}
              <strong>{DATOS_PAGO_RAVIOLES.alias}</strong> ({DATOS_PAGO_RAVIOLES.titular}), que las
              cantidades de pollo y verdura son correctas y que retiraré mis cajas el{" "}
              <strong>{ENTREGA_RAVIOLES_LABEL}</strong>.
            </span>
          </label>

          {estadoEnvio && (
            <div className="flex items-center gap-2 rounded-xl bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-900">
              <Loader2 className="h-4 w-4 animate-spin text-amber-600" />
              <span>{estadoEnvio}</span>
            </div>
          )}

          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <button
              type="button"
              disabled={isEnviando}
              onClick={() => {
                setErrorMsg(null);
                setPaso("PEDIDO");
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <ArrowLeft className="h-4 w-4" />
              Editar pedido
            </button>
            <button
              type="button"
              disabled={isEnviando || !confirmacionFinal}
              onClick={handleEnviarPedido}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isEnviando ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Enviando pedido...
                </>
              ) : (
                <>
                  <Upload className="h-4 w-4" />
                  Confirmar y enviar pedido
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* ─── PASO 4: PANTALLA DE ÉXITO ─── */}
      {paso === "EXITO" && resultadoExito && (
        <div className="space-y-5 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
            <CheckCircle2 className="h-8 w-8" />
          </div>
          <div>
            <h2 className="text-xl font-extrabold text-slate-900">
              {resultadoExito.yaRegistrado
                ? "Tu pedido ya estaba registrado"
                : "¡Pedido registrado correctamente!"}
            </h2>
            <p className="mt-1 text-sm text-slate-600">
              Código de referencia:{" "}
              <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono font-bold text-slate-900">
                RAV-{resultadoExito.codigoCorto}
              </span>
            </p>
          </div>

          <div className="mx-auto max-w-md space-y-2 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-left text-sm">
            <div className="flex justify-between">
              <span className="text-slate-500">Pollo / Verdura</span>
              <span className="font-bold text-slate-900">
                {resultadoExito.cajasPollo} pollo · {resultadoExito.cajasVerdura} verdura (
                {resultadoExito.cajasPollo + resultadoExito.cajasVerdura} cajas)
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Importe informado</span>
              <span className="font-bold text-slate-900">
                {formatPrecioRavioles(resultadoExito.importeTotal)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Crédito pendiente de aprobación</span>
              <span className="font-bold text-emerald-700">
                {formatPrecioRavioles(resultadoExito.creditoTotal)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Retiro de cajas</span>
              <span className="font-bold text-slate-900">{ENTREGA_RAVIOLES_LABEL}</span>
            </div>
          </div>

          <div className="mx-auto flex max-w-md items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-left text-xs text-emerald-900">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            <p>
              Tu pedido quedó en estado <strong>Pendiente de revisión</strong>. Cuando
              administración verifique el comprobante
              {resultadoExito.identidadEstado === "NO_ENCONTRADA" ? " y tu identidad" : ""} y apruebe
              el pago, el crédito de{" "}
              <strong>{formatPrecioRavioles(resultadoExito.creditoTotal)}</strong> se acreditará en
              tu saldo a favor.
            </p>
          </div>

          <button
            type="button"
            onClick={handleNuevoPedido}
            className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
          >
            Cargar otro pedido
          </button>
        </div>
      )}
    </div>
  );
}
