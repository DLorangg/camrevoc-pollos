"use client";

import { useState, useTransition, useRef } from "react";
import Link from "next/link";
import {
  Search,
  CheckCircle2,
  AlertCircle,
  Users,
  UserPlus,
  Trash2,
  Upload,
  Loader2,
  FileCheck,
  ArrowRight,
  HelpCircle,
  Clock,
  Wallet,
} from "lucide-react";
import BankCardCampamento from "@/components/campamento/BankCardCampamento";
import { formatPrecio } from "@/config/campamento";
import type { DisponibilidadSaldoCampamentoDTO } from "@/types/campamento";
import { calcularDesglosePagoConSaldo } from "@/lib/campamento/pagos-saldo";
import {
  buscarInscriptoPorDni,
  prepararSubidaPagoFamilia,
  renovarSubidaPagoFamilia,
  confirmarSubidaPagoFamilia,
  cancelarSubidaPagoFamilia,
  consultarDisponibilidadSaldoCampamento,
  consultarResumenBecaCampamento,
  solicitarPagoSoloSaldoFamilia,
  prepararSolicitudPagoSaldoConComplemento,
  confirmarSolicitudPagoSaldoConComplemento,
  type BuscarInscriptoPagoResult,
} from "@/app/campamento/actions/familia-pagos";

type InscriptoEncontrado = NonNullable<BuscarInscriptoPagoResult["inscripto"]>;
type FaseEnvio = "idle" | "preparando" | "subiendo" | "confirmando";

const MAX_PARTICIPANTES_POR_PAGO = 6;
const MAX_HERMANOS_ADICIONALES = MAX_PARTICIPANTES_POR_PAGO - 1; // 5 hermanos + 1 principal = 6
const MAX_MONTO_PARTICIPANTE = 5_000_000;
const MIN_COMPROBANTE_BYTES = 12;
const MAX_COMPROBANTE_BYTES = 10 * 1024 * 1024; // 10 MB
const UPLOAD_HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000; // 2 minutos

const EXTENSIONES_PERMITIDAS = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);
const ACCEPT_COMPROBANTE =
  ".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf";

export interface HermanoItem {
  dni: string;
  inscripto: InscriptoEncontrado;
  monto: string;
}

function formatTamanoArchivo(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function validarArchivoCliente(file: File): string | null {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return "El archivo seleccionado está vacío. Elegí una imagen (JPG, PNG, WEBP) o un PDF válido.";
  }
  if (file.size < MIN_COMPROBANTE_BYTES) {
    return "El archivo seleccionado no es válido o está dañado.";
  }
  if (file.size > MAX_COMPROBANTE_BYTES) {
    return `El archivo pesa ${formatTamanoArchivo(file.size)} y supera el máximo permitido de 10 MB.`;
  }

  const lowerName = file.name.trim().toLowerCase();
  const dotIdx = lowerName.lastIndexOf(".");
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : "";
  if (!EXTENSIONES_PERMITIDAS.has(ext)) {
    return "Formato de archivo no admitido. Seleccioná una imagen JPG, PNG o WEBP, o un documento PDF.";
  }

  return null;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function calcularHuellaYCabeceraArchivo(
  file: File,
): Promise<{ sha256: string; cabeceraHex: string }> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("SUBTLE_CRYPTO_UNAVAILABLE");
  }
  const ab = await file.arrayBuffer();
  const view = new Uint8Array(ab);
  const headerSlice = view.subarray(0, Math.min(16, view.byteLength));
  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", ab);
  return {
    sha256: bytesToHex(new Uint8Array(digestBuffer)),
    cabeceraHex: bytesToHex(headerSlice),
  };
}

export default function FamiliaPagosForm() {
  // Estado de Paso 1 (Participante principal)
  const [dniPrincipal, setDniPrincipal] = useState("");
  const [buscandoPrincipal, startBuscarPrincipal] = useTransition();
  const [errorPrincipal, setErrorPrincipal] = useState<string | null>(null);
  const [inscriptoPrincipal, setInscriptoPrincipal] = useState<InscriptoEncontrado | null>(null);
  const [confirmadoPrincipal, setConfirmadoPrincipal] = useState(false);
  const [montoPrincipal, setMontoPrincipal] = useState<string>("");

  // Estado de Paso 2 (Hermanos dinámicos: hasta 5 hermanos adicionales = 6 participantes totales)
  const [hermanos, setHermanos] = useState<HermanoItem[]>([]);
  const [mostrarBuscarHermano, setMostrarBuscarHermano] = useState(false);
  const [dniHermano, setDniHermano] = useState("");
  const [buscandoHermano, startBuscarHermano] = useTransition();
  const [errorHermano, setErrorHermano] = useState<string | null>(null);
  const [hermanoEncontrado, setHermanoEncontrado] = useState<InscriptoEncontrado | null>(null);

  // Estado de Saldo a Favor (consultado únicamente tras confirmar al participante con pagoToken)
  const [disponibilidadSaldo, setDisponibilidadSaldo] =
    useState<DisponibilidadSaldoCampamentoDTO | null>(null);
  const [montoBecaFondoEtapa, setMontoBecaFondoEtapa] = useState<number>(0);
  const [cargandoSaldo, setCargandoSaldo] = useState(false);
  const [usarSaldoFavor, setUsarSaldoFavor] = useState(false);
  const [montoSaldoAplicar, setMontoSaldoAplicar] = useState<string>("");
  const [incluirComplementoSaldo, setIncluirComplementoSaldo] = useState(true);
  const [resumenExitoSaldo, setResumenExitoSaldo] = useState<{
    montoSaldo: number;
    montoComplemento: number;
    esEfectivo: boolean;
  } | null>(null);
  const saldoAttemptIdempotencyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const pendingSaldoUploadRetryRef = useRef<{ fingerprint: string; uploadAuthToken: string } | null>(
    null,
  );

  // Paso 4: Comprobante y datos de contacto
  const [comprobante, setComprobante] = useState<File | null>(null);
  const [errorArchivo, setErrorArchivo] = useState<string | null>(null);
  const [esEfectivo, setEsEfectivo] = useState(false);
  const [recibidoPor, setRecibidoPor] = useState("");
  const [telefono, setTelefono] = useState("");
  const [observaciones, setObservaciones] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Envío final, fases y bloqueo sincrónico anti-doble clic
  const [isSubmitting, startSubmit] = useTransition();
  const [faseEnvio, setFaseEnvio] = useState<FaseEnvio>("idle");
  const [errorEnvio, setErrorEnvio] = useState<string | null>(null);
  const [exito, setExito] = useState(false);
  const submittingLockRef = useRef(false);
  const pendingUploadRetryRef = useRef<{ fingerprint: string; uploadAuthToken: string } | null>(null);

  const enviandoActivo = isSubmitting || faseEnvio !== "idle";
  const limiteParticipantesAlcanzado = hermanos.length >= MAX_HERMANOS_ADICIONALES;

  // ─── Buscar Principal ────────────────────────────────────────────────────────
  const handleBuscarPrincipal = (e: React.FormEvent) => {
    e.preventDefault();
    if (buscandoPrincipal || enviandoActivo) return;
    setErrorPrincipal(null);
    setInscriptoPrincipal(null);
    setConfirmadoPrincipal(false);
    setDisponibilidadSaldo(null);
    setMontoBecaFondoEtapa(0);
    setUsarSaldoFavor(false);
    setMontoSaldoAplicar("");
    setIncluirComplementoSaldo(true);
    setResumenExitoSaldo(null);
    saldoAttemptIdempotencyRef.current = null;
    pendingSaldoUploadRetryRef.current = null;

    startBuscarPrincipal(async () => {
      try {
        const res = await buscarInscriptoPorDni(dniPrincipal);
        if (res.ok && res.inscripto) {
          setInscriptoPrincipal(res.inscripto);
          setMontoPrincipal(
            res.inscripto.saldoPendiente > 0 ? String(Math.trunc(res.inscripto.saldoPendiente)) : "",
          );
        } else {
          setErrorPrincipal(
            res.error ||
              "No encontramos ninguna inscripción con este DNI. Verificá el número o completá la inscripción primero.",
          );
        }
      } catch {
        setErrorPrincipal(
          "Ocurrió un problema de conexión al consultar el DNI. Verificá tu internet e intentá nuevamente.",
        );
      }
    });
  };

  const handleConfirmarPrincipal = () => {
    if (!inscriptoPrincipal) return;
    setConfirmadoPrincipal(true);
    setErrorEnvio(null);
    setDisponibilidadSaldo(null);
    setMontoBecaFondoEtapa(0);
    setUsarSaldoFavor(false);
    setMontoSaldoAplicar("");
    setIncluirComplementoSaldo(true);

    // Consultar resumen de Beca / Fondo de etapa incluso si saldoPendiente === 0 (beca 100%)
    consultarResumenBecaCampamento({
      dni: inscriptoPrincipal.dni,
      pagoToken: inscriptoPrincipal.pagoToken,
    })
      .then((res) => {
        if (res.ok && typeof res.montoBecaFondoEtapa === "number" && res.montoBecaFondoEtapa > 0) {
          setMontoBecaFondoEtapa(res.montoBecaFondoEtapa);
        }
      })
      .catch(() => {
        // Si falla la consulta de beca, no bloquea el flujo normal de pagos
      });

    if (inscriptoPrincipal.saldoPendiente <= 0) {
      return;
    }

    setCargandoSaldo(true);
    consultarDisponibilidadSaldoCampamento({
      dni: inscriptoPrincipal.dni,
      pagoToken: inscriptoPrincipal.pagoToken,
    })
      .then((res) => {
        if (res.ok && res.disponibilidad) {
          setDisponibilidadSaldo(res.disponibilidad);
        }
      })
      .catch(() => {
        // Si falla la consulta de saldo, el flujo normal de transferencia/efectivo sigue disponible sin bloqueo
      })
      .finally(() => {
        setCargandoSaldo(false);
      });
  };

  const deudaVigentePrincipal =
    disponibilidadSaldo && typeof disponibilidadSaldo.deudaActual === "number" && disponibilidadSaldo.deudaActual > 0
      ? disponibilidadSaldo.deudaActual
      : inscriptoPrincipal?.saldoPendiente ?? 0;

  const handleToggleUsarSaldoFavor = (checked: boolean) => {
    setUsarSaldoFavor(checked);
    setErrorEnvio(null);
    if (!checked || !disponibilidadSaldo || !inscriptoPrincipal) {
      setMontoSaldoAplicar("");
      setIncluirComplementoSaldo(true);
      if (inscriptoPrincipal && deudaVigentePrincipal > 0) {
        setMontoPrincipal(String(Math.trunc(deudaVigentePrincipal)));
      }
      return;
    }
    const maxAplicable = disponibilidadSaldo.saldoAplicableMaximo;
    const remanente = Math.max(0, deudaVigentePrincipal - maxAplicable);
    setMontoSaldoAplicar(String(maxAplicable));
    setIncluirComplementoSaldo(remanente > 0);
    setMontoPrincipal(remanente > 0 ? String(remanente) : "0");
    if (remanente === 0) {
      setEsEfectivo(false);
      setRecibidoPor("");
      setComprobante(null);
      setErrorArchivo(null);
    }
  };

  const handleCambiarMontoSaldo = (valor: string) => {
    setMontoSaldoAplicar(valor);
    setErrorEnvio(null);
    if (!inscriptoPrincipal || !disponibilidadSaldo) return;
    const n = Number(valor);
    const saldoVal = Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), disponibilidadSaldo.saldoAplicableMaximo) : 0;
    const remanente = Math.max(0, deudaVigentePrincipal - saldoVal);
    if (remanente === 0) {
      setIncluirComplementoSaldo(false);
      setMontoPrincipal("0");
      setEsEfectivo(false);
      setRecibidoPor("");
    } else if (incluirComplementoSaldo) {
      setMontoPrincipal(String(remanente));
    }
  };

  // ─── Buscar y Gestionar Hermanos (hasta 6 participantes totales) ─────────────
  const handleBuscarHermano = (e: React.FormEvent) => {
    e.preventDefault();
    if (buscandoHermano || enviandoActivo) return;
    setErrorHermano(null);
    setHermanoEncontrado(null);

    if (limiteParticipantesAlcanzado) {
      setErrorHermano(
        `No se pueden incluir más de ${MAX_PARTICIPANTES_POR_PAGO} participantes en un mismo envío.`,
      );
      return;
    }

    const cleanDni = dniHermano.trim();
    if (!cleanDni) return;

    if (cleanDni === inscriptoPrincipal?.dni || cleanDni === dniPrincipal.trim()) {
      setErrorHermano("El DNI ingresado corresponde al participante principal ya seleccionado.");
      return;
    }

    if (hermanos.some((h) => h.inscripto.dni === cleanDni)) {
      setErrorHermano("Este hermano/a ya fue agregado a la lista de la transferencia.");
      return;
    }

    startBuscarHermano(async () => {
      try {
        const res = await buscarInscriptoPorDni(cleanDni);
        if (res.ok && res.inscripto) {
          setHermanoEncontrado(res.inscripto);
        } else {
          setErrorHermano(
            res.error ||
              "No encontramos ninguna inscripción con este DNI. Verificá el número o completá la inscripción primero.",
          );
        }
      } catch {
        setErrorHermano(
          "Ocurrió un problema de conexión al buscar el DNI del hermano/a. Intentá nuevamente.",
        );
      }
    });
  };

  const handleAgregarHermano = (ins: InscriptoEncontrado) => {
    if (hermanos.length >= MAX_HERMANOS_ADICIONALES) {
      setMostrarBuscarHermano(false);
      setHermanoEncontrado(null);
      return;
    }
    if (ins.dni === inscriptoPrincipal?.dni || hermanos.some((h) => h.dni === ins.dni)) {
      return;
    }
    setHermanos((prev) => [
      ...prev,
      {
        dni: ins.dni,
        inscripto: ins,
        monto: ins.saldoPendiente > 0 ? String(Math.trunc(ins.saldoPendiente)) : "",
      },
    ]);
    if (usarSaldoFavor) {
      setUsarSaldoFavor(false);
      setMontoSaldoAplicar("");
      setIncluirComplementoSaldo(true);
      if (inscriptoPrincipal && inscriptoPrincipal.saldoPendiente > 0) {
        setMontoPrincipal(String(Math.trunc(inscriptoPrincipal.saldoPendiente)));
      }
    }
    setHermanoEncontrado(null);
    setDniHermano("");
    setMostrarBuscarHermano(false);
    setErrorHermano(null);
  };

  const handleQuitarHermano = (dni: string) => {
    if (enviandoActivo) return;
    setHermanos((prev) => prev.filter((h) => h.dni !== dni));
  };

  const handleActualizarMontoHermano = (dni: string, monto: string) => {
    setHermanos((prev) => prev.map((h) => (h.dni === dni ? { ...h, monto } : h)));
  };

  const handleSeleccionarArchivo = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorArchivo(null);
    setErrorEnvio(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setComprobante(null);
      return;
    }

    const validationError = validarArchivoCliente(file);
    if (validationError) {
      setComprobante(null);
      setErrorArchivo(validationError);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      return;
    }

    setComprobante(file);
  };

  // Total transferido calculado (Principal + todos los Hermanos)
  const montoPrinNum = Number(montoPrincipal);
  const montoPrinValido = Number.isFinite(montoPrinNum) ? montoPrinNum : 0;
  const montoHermanosTotal = hermanos.reduce((acc, h) => {
    const n = Number(h.monto);
    return acc + (Number.isFinite(n) ? n : 0);
  }, 0);
  const montoTotalTransferido = montoPrinValido + montoHermanosTotal;

  // Cálculo reactivo cuando el participante elige aplicar saldo a favor
  const usarSaldoActivo =
    usarSaldoFavor &&
    hermanos.length === 0 &&
    Boolean(disponibilidadSaldo?.tieneSaldoDisponible);
  const montoSaldoNum = Number(montoSaldoAplicar);
  const montoSaldoValido =
    usarSaldoActivo && Number.isFinite(montoSaldoNum) && montoSaldoNum > 0
      ? Math.trunc(montoSaldoNum)
      : 0;
  const montoComplementoSaldoValido =
    usarSaldoActivo && incluirComplementoSaldo && montoPrinValido > 0
      ? Math.trunc(montoPrinValido)
      : 0;
  const desgloseSaldo =
    usarSaldoActivo && inscriptoPrincipal && disponibilidadSaldo
      ? calcularDesglosePagoConSaldo({
          deudaActual: deudaVigentePrincipal,
          saldoAplicableMaximo: disponibilidadSaldo.saldoAplicableMaximo,
          montoSaldoSolicitado: montoSaldoValido,
          montoComplementoSolicitado: montoComplementoSaldoValido,
        })
      : null;
  const requiereComprobanteActual = usarSaldoActivo
    ? Boolean(desgloseSaldo?.requiereComprobante)
    : true;
  const totalCombinadoSaldo = usarSaldoActivo
    ? montoSaldoValido + montoComplementoSaldoValido
    : montoTotalTransferido;

  // ─── Renderizado de Avisos de Pagos Pendientes y Rechazados ──────────────────
  const renderAvisosParticipante = (ins: InscriptoEncontrado) => {
    const tienePendientes = ins.pagosPendientes && ins.pagosPendientes.length > 0;
    const tieneRechazado = Boolean(ins.pagoRechazado);

    if (!tienePendientes && !tieneRechazado) return null;

    return (
      <div className="space-y-2.5">
        {tienePendientes && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950 shadow-2xs">
            <Clock className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold text-amber-900">
                {ins.pagosPendientes!.length === 1 ? (
                  <>
                    ⏳ Tenés un comprobante en revisión por{" "}
                    {formatPrecio(ins.pagosPendientes![0].monto)}
                  </>
                ) : (
                  <>
                    ⏳ Tenés {ins.pagosPendientes!.length} comprobantes en revisión por un total de{" "}
                    {formatPrecio(ins.montoPendienteTotal || 0)}
                  </>
                )}
              </p>
              <p className="text-amber-900 leading-relaxed">
                {ins.pagosPendientes!.length === 1 ? (
                  <>
                    Enviado el{" "}
                    <strong>
                      {new Date(ins.pagosPendientes![0].created_at).toLocaleDateString("es-AR", {
                        day: "2-digit",
                        month: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                      hs
                    </strong>
                    . El pago se reflejará en tu saldo una vez que coordinación lo valide.
                  </>
                ) : (
                  <>
                    El último fue enviado el{" "}
                    <strong>
                      {new Date(ins.pagosPendientes![0].created_at).toLocaleDateString("es-AR", {
                        day: "2-digit",
                        month: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                      hs
                    </strong>
                    . Los pagos se reflejarán en tu saldo una vez que coordinación los valide.
                  </>
                )}
              </p>
              <p className="text-[11px] text-amber-800 font-medium">
                ℹ️ No es necesario volver a transferir este importe mientras se encuentre en proceso de verificación.
              </p>
            </div>
          </div>
        )}

        {ins.pagoRechazado && (
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-300 bg-rose-50 p-3.5 text-xs text-rose-950 shadow-2xs">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold text-rose-900">
                ⚠️ Tenés un comprobante rechazado por coordinación:
              </p>
              <p className="italic text-rose-950 bg-rose-100/90 px-2.5 py-1.5 rounded-lg border border-rose-200 font-medium">
                &ldquo;{ins.pagoRechazado.motivo}&rdquo;
              </p>
              <p className="text-[11px] text-rose-700">
                Podés volver a transferir o adjuntar el comprobante correspondiente abajo.
              </p>
            </div>
          </div>
        )}
      </div>
    );
  };

  // ─── Envío Final (Subida Directa Autorizada hasta 10 MB) ────────────────────
  const handleSubmitFinal = (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingLockRef.current || enviandoActivo) {
      return;
    }
    setErrorEnvio(null);

    if (!inscriptoPrincipal || !confirmadoPrincipal) {
      setErrorEnvio("Debés confirmar al participante principal.");
      return;
    }

    // ─── Rama A: Solicitud con Saldo a Favor (100% saldo o saldo + complemento) ──
    if (usarSaldoActivo && disponibilidadSaldo) {
      if (
        montoSaldoAplicar.trim() === "" ||
        !Number.isFinite(montoSaldoNum) ||
        !Number.isInteger(montoSaldoNum) ||
        montoSaldoNum <= 0
      ) {
        setErrorEnvio(
          "Ingresá un monto entero positivo válido de saldo a favor a aplicar (sin centavos).",
        );
        return;
      }

      if (montoSaldoNum > disponibilidadSaldo.saldoAplicableMaximo) {
        setErrorEnvio(
          `El saldo a aplicar no puede superar el máximo disponible (${formatPrecio(disponibilidadSaldo.saldoAplicableMaximo)}).`,
        );
        return;
      }

      const complementoFinal = incluirComplementoSaldo ? montoPrinNum : 0;
      if (incluirComplementoSaldo) {
        if (
          montoPrincipal.trim() === "" ||
          !Number.isFinite(complementoFinal) ||
          !Number.isInteger(complementoFinal) ||
          complementoFinal <= 0 ||
          complementoFinal > MAX_MONTO_PARTICIPANTE
        ) {
          setErrorEnvio(
            "El monto complementario a abonar debe ser un número entero positivo válido (sin centavos).",
          );
          return;
        }
      }

      if (montoSaldoNum + complementoFinal > deudaVigentePrincipal) {
        setErrorEnvio(
          `La suma del saldo a aplicar (${formatPrecio(montoSaldoNum)}) y el complemento (${formatPrecio(complementoFinal)}) supera la deuda actual del campamento (${formatPrecio(deudaVigentePrincipal)}).`,
        );
        return;
      }

      if (complementoFinal > 0) {
        if (esEfectivo && !recibidoPor.trim()) {
          setErrorEnvio("Para pagos en efectivo, debés indicar quién recibió el dinero.");
          return;
        }
        if (!comprobante) {
          setErrorEnvio(
            esEfectivo
              ? "Debés adjuntar una foto del recibo en papel por el monto complementario."
              : "Debés adjuntar el comprobante de la transferencia por el monto complementario.",
          );
          return;
        }
        const clientFileErr = validarArchivoCliente(comprobante);
        if (clientFileErr) {
          setErrorArchivo(clientFileErr);
          setErrorEnvio(clientFileErr);
          return;
        }
      }

      submittingLockRef.current = true;
      setFaseEnvio("preparando");

      startSubmit(async () => {
        try {
          // Clave de idempotencia estable ante doble clic o reintentos de red de la misma operación
          const attemptFp = `${inscriptoPrincipal.dni}:${montoSaldoNum}:${complementoFinal}:${esEfectivo}:${recibidoPor.trim()}:${comprobante?.name ?? ""}:${comprobante?.size ?? 0}`;
          if (saldoAttemptIdempotencyRef.current?.fingerprint !== attemptFp) {
            const rand =
              typeof globalThis.crypto?.randomUUID === "function"
                ? globalThis.crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            saldoAttemptIdempotencyRef.current = {
              fingerprint: attemptFp,
              key: `fam-saldo:${rand}`,
            };
          }
          const idemKey = saldoAttemptIdempotencyRef.current.key;

          if (complementoFinal === 0) {
            // 100% con saldo (o solo aplicación de saldo sin transferencia): sin subida de archivo
            setFaseEnvio("confirmando");
            const res = await solicitarPagoSoloSaldoFamilia({
              dni: inscriptoPrincipal.dni,
              pagoToken: inscriptoPrincipal.pagoToken,
              montoSaldo: montoSaldoNum,
              telefono,
              observaciones,
              idempotencyKey: idemKey,
            });

            if (res.ok) {
              saldoAttemptIdempotencyRef.current = null;
    pendingSaldoUploadRetryRef.current = null;
              setResumenExitoSaldo({
                montoSaldo: montoSaldoNum,
                montoComplemento: 0,
                esEfectivo: false,
              });
              setExito(true);
            } else {
              setErrorEnvio(
                res.error || "No se pudo registrar la solicitud de pago con saldo a favor.",
              );
            }
            return;
          }

          // Combinado: saldo a favor + transferencia/efectivo con comprobante verificado
          if (!comprobante) return;
          let fileMeta: { sha256: string; cabeceraHex: string };
          try {
            fileMeta = await calcularHuellaYCabeceraArchivo(comprobante);
          } catch {
            setErrorEnvio(
              "No se pudo leer el archivo seleccionado en tu navegador. Volvé a elegir el comprobante e intentá de nuevo.",
            );
            return;
          }

          const fullRetryFp = `${attemptFp}:${fileMeta.sha256}`;
          if (pendingSaldoUploadRetryRef.current?.fingerprint === fullRetryFp) {
            setFaseEnvio("confirmando");
            const retryConfirmRes = await confirmarSolicitudPagoSaldoConComplemento(
              pendingSaldoUploadRetryRef.current.uploadAuthToken,
            );
            if (retryConfirmRes.ok) {
              saldoAttemptIdempotencyRef.current = null;
              pendingSaldoUploadRetryRef.current = null;
              setResumenExitoSaldo({
                montoSaldo: montoSaldoNum,
                montoComplemento: complementoFinal,
                esEfectivo,
              });
              setExito(true);
            } else {
              setErrorEnvio(
                retryConfirmRes.error ||
                  "Ocurrió un error al confirmar la solicitud con saldo a favor. Intentá nuevamente.",
              );
            }
            return;
          }

          const prepRes = await prepararSolicitudPagoSaldoConComplemento({
            dni: inscriptoPrincipal.dni,
            pagoToken: inscriptoPrincipal.pagoToken,
            montoSaldo: montoSaldoNum,
            montoComplemento: complementoFinal,
            esEfectivo,
            recibidoPor: esEfectivo ? recibidoPor.trim() : null,
            telefono,
            observaciones,
            archivo: {
              nombre: comprobante.name,
              tamanoBytes: comprobante.size,
              tipoDeclarado: comprobante.type || null,
              sha256: fileMeta.sha256,
              cabeceraHex: fileMeta.cabeceraHex,
            },
            idempotencyKey: idemKey,
          });

          if (prepRes.ok && prepRes.yaRegistrado) {
            saldoAttemptIdempotencyRef.current = null;
            pendingSaldoUploadRetryRef.current = null;
            setResumenExitoSaldo({
              montoSaldo: montoSaldoNum,
              montoComplemento: complementoFinal,
              esEfectivo,
            });
            setExito(true);
            return;
          }

          if (
            !prepRes.ok ||
            !prepRes.signedUploadUrl ||
            !prepRes.uploadAuthToken ||
            !prepRes.contentType ||
            !prepRes.extension
          ) {
            setErrorEnvio(
              prepRes.error ||
                "No se pudo autorizar el envío del comprobante complementario. Intentá nuevamente.",
            );
            return;
          }

          setFaseEnvio("subiendo");
          const normalizedBlob = new File(
            [comprobante],
            `comprobante.${prepRes.extension}`,
            { type: prepRes.contentType },
          );
          const uploadBody = new FormData();
          uploadBody.append("cacheControl", "3600");
          uploadBody.append("", normalizedBlob);

          let uploadHttpOk = false;
          try {
            const uploadResp = await fetch(prepRes.signedUploadUrl, {
              method: "PUT",
              headers: { "x-upsert": "false" },
              body: uploadBody,
            });
            uploadHttpOk = uploadResp.ok;
          } catch {
            uploadHttpOk = false;
          }

          if (!uploadHttpOk) {
            setErrorEnvio(
              "No se pudo subir el comprobante por un problema de conexión. Tu solicitud aún no fue registrada; volvé a intentar.",
            );
            return;
          }

          pendingSaldoUploadRetryRef.current = {
            fingerprint: fullRetryFp,
            uploadAuthToken: prepRes.uploadAuthToken,
          };

          setFaseEnvio("confirmando");
          const confirmRes = await confirmarSolicitudPagoSaldoConComplemento(
            prepRes.uploadAuthToken,
          );
          if (confirmRes.ok) {
            saldoAttemptIdempotencyRef.current = null;
            pendingSaldoUploadRetryRef.current = null;
            setResumenExitoSaldo({
              montoSaldo: montoSaldoNum,
              montoComplemento: complementoFinal,
              esEfectivo,
            });
            setExito(true);
          } else {
            setErrorEnvio(
              confirmRes.error ||
                "Ocurrió un error al confirmar la solicitud con saldo a favor. Intentá nuevamente.",
            );
          }
        } catch {
          setErrorEnvio(
            "Se interrumpió la conexión durante el envío. Verificá el estado de cuenta antes de reintentar.",
          );
        } finally {
          setFaseEnvio("idle");
          submittingLockRef.current = false;
        }
      });
      return;
    }

    if (1 + hermanos.length > MAX_PARTICIPANTES_POR_PAGO) {
      setErrorEnvio(
        `No se pueden incluir más de ${MAX_PARTICIPANTES_POR_PAGO} participantes en un mismo envío.`,
      );
      return;
    }

    if (
      montoPrincipal.trim() === "" ||
      !Number.isFinite(montoPrinNum) ||
      !Number.isInteger(montoPrinNum) ||
      montoPrinNum <= 0 ||
      montoPrinNum > MAX_MONTO_PARTICIPANTE
    ) {
      setErrorEnvio(
        `El monto correspondiente a ${inscriptoPrincipal.nombre} debe ser un número entero positivo válido (sin centavos).`,
      );
      return;
    }

    for (const h of hermanos) {
      const mNum = Number(h.monto);
      if (
        h.monto.trim() === "" ||
        !Number.isFinite(mNum) ||
        !Number.isInteger(mNum) ||
        mNum <= 0 ||
        mNum > MAX_MONTO_PARTICIPANTE
      ) {
        setErrorEnvio(
          `El monto asignado a su hermano/a ${h.inscripto.nombre} debe ser un número entero positivo válido (sin centavos).`,
        );
        return;
      }
    }

    if (esEfectivo && !recibidoPor.trim()) {
      setErrorEnvio("Para pagos en efectivo, debés indicar quién recibió el dinero.");
      return;
    }

    if (!comprobante) {
      setErrorEnvio(
        esEfectivo
          ? "Debés adjuntar una foto del recibo o papel entregado por quien recibió el dinero."
          : "Debés adjuntar el archivo de comprobante de la transferencia.",
      );
      return;
    }

    const clientFileErr = validarArchivoCliente(comprobante);
    if (clientFileErr) {
      setErrorArchivo(clientFileErr);
      setErrorEnvio(clientFileErr);
      return;
    }

    submittingLockRef.current = true;
    setFaseEnvio("preparando");

    startSubmit(async () => {
      let currentUploadAuthToken: string | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      try {
        const items = [
          {
            dni: inscriptoPrincipal.dni,
            pagoToken: inscriptoPrincipal.pagoToken,
            monto: montoPrinNum,
          },
          ...hermanos.map((h) => ({
            dni: h.inscripto.dni,
            pagoToken: h.inscripto.pagoToken,
            monto: Number(h.monto),
          })),
        ];

        let fileMeta: { sha256: string; cabeceraHex: string };
        try {
          fileMeta = await calcularHuellaYCabeceraArchivo(comprobante);
        } catch {
          setErrorEnvio(
            "No se pudo leer el archivo seleccionado en tu navegador. Volvé a elegir el comprobante e intentá de nuevo.",
          );
          return;
        }

        const attemptFingerprint = JSON.stringify({
          items: items.map((it) => `${it.dni}:${it.monto}`),
          esEfectivo,
          recibidoPor: esEfectivo ? recibidoPor.trim().toLowerCase() : "",
          sha256: fileMeta.sha256,
        });

        const previousTokenForSameAttempt =
          pendingUploadRetryRef.current?.fingerprint === attemptFingerprint
            ? pendingUploadRetryRef.current.uploadAuthToken
            : null;

        // Paso A: Autorizar subida y reclamar idempotencia en el servidor
        const prepRes = await prepararSubidaPagoFamilia({
          items,
          esEfectivo,
          recibidoPor: esEfectivo ? recibidoPor.trim() : null,
          telefono,
          observaciones,
          archivo: {
            nombre: comprobante.name,
            tamanoBytes: comprobante.size,
            tipoDeclarado: comprobante.type || null,
            sha256: fileMeta.sha256,
            cabeceraHex: fileMeta.cabeceraHex,
          },
          previousUploadAuthToken: previousTokenForSameAttempt,
        });

        if (prepRes.ok && prepRes.yaRegistrado) {
          pendingUploadRetryRef.current = null;
          setExito(true);
          return;
        }

        if (
          !prepRes.ok ||
          !prepRes.signedUploadUrl ||
          !prepRes.uploadAuthToken ||
          !prepRes.contentType ||
          !prepRes.extension
        ) {
          setErrorEnvio(
            prepRes.error || "No se pudo autorizar el envío del comprobante. Intentá nuevamente.",
          );
          return;
        }

        currentUploadAuthToken = prepRes.uploadAuthToken;
        pendingUploadRetryRef.current = {
          fingerprint: attemptFingerprint,
          uploadAuthToken: currentUploadAuthToken,
        };

        // Paso B: Subida directa del navegador a Supabase Storage usando la URL firmada de un solo uso
        setFaseEnvio("subiendo");

        heartbeatTimer = setInterval(async () => {
          if (!currentUploadAuthToken) return;
          try {
            const renewRes = await renovarSubidaPagoFamilia(currentUploadAuthToken);
            if (renewRes.ok && renewRes.uploadAuthToken) {
              currentUploadAuthToken = renewRes.uploadAuthToken;
              pendingUploadRetryRef.current = {
                fingerprint: attemptFingerprint,
                uploadAuthToken: currentUploadAuthToken,
              };
            }
          } catch {
            // Si la renovación puntual falla por fluctuación de red, el lease inicial es de 10 minutos
          }
        }, UPLOAD_HEARTBEAT_INTERVAL_MS);

        const normalizedBlob = new File(
          [comprobante],
          `comprobante.${prepRes.extension}`,
          { type: prepRes.contentType },
        );
        const uploadBody = new FormData();
        uploadBody.append("cacheControl", "3600");
        uploadBody.append("", normalizedBlob);

        let uploadHttpOk = false;
        try {
          const uploadResp = await fetch(prepRes.signedUploadUrl, {
            method: "PUT",
            headers: {
              "x-upsert": "false",
            },
            body: uploadBody,
          });
          uploadHttpOk = uploadResp.ok;
        } catch {
          uploadHttpOk = false;
        } finally {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        }

        if (!uploadHttpOk) {
          // Intentar liberar de forma segura la reserva para permitir reintento inmediato
          try {
            const cancelRes = await cancelarSubidaPagoFamilia(currentUploadAuthToken);
            if (cancelRes.ok) {
              pendingUploadRetryRef.current = null;
            }
          } catch {
            // Si el dispositivo sigue sin red, `pendingUploadRetryRef` permite recuperar al reconectar
          }
          setErrorEnvio(
            "No se pudo completar la subida del archivo por un problema de conexión. Tu pago aún no fue registrado; verificá tu señal y volvé a presionar enviar.",
          );
          return;
        }

        // Paso C: Verificación criptográfica del archivo en servidor y registro transaccional
        setFaseEnvio("confirmando");
        const confirmRes = await confirmarSubidaPagoFamilia(currentUploadAuthToken);

        if (confirmRes.ok) {
          pendingUploadRetryRef.current = null;
          setExito(true);
        } else {
          pendingUploadRetryRef.current = null;
          setErrorEnvio(
            confirmRes.error ||
              "Ocurrió un error al confirmar el comprobante. Verificá tu estado de cuenta antes de reintentar.",
          );
        }
      } catch {
        setErrorEnvio(
          "Se interrumpió la conexión durante el envío. Por favor aguardá unos instantes y verificá el estado de cuenta del DNI antes de volver a enviar.",
        );
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
        }
        setFaseEnvio("idle");
        submittingLockRef.current = false;
      }
    });
  };

  // ─── Pantalla de Éxito ───────────────────────────────────────────────────────
  if (exito) {
    const fueConSaldo = Boolean(resumenExitoSaldo);
    const totalExito = resumenExitoSaldo
      ? resumenExitoSaldo.montoSaldo + resumenExitoSaldo.montoComplemento
      : montoTotalTransferido;

    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <div className="rounded-3xl border border-emerald-200 bg-white p-8 shadow-xl text-center space-y-6 animate-in fade-in zoom-in-95 duration-300">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100">
            <CheckCircle2 className="h-9 w-9 text-emerald-600" />
          </div>

          <div>
            <h2 className="text-2xl font-black text-slate-900">
              {fueConSaldo
                ? resumenExitoSaldo!.montoComplemento > 0
                  ? "¡Solicitud enviada correctamente!"
                  : "¡Solicitud de uso de saldo enviada!"
                : "¡Comprobante enviado correctamente! 📄"}
            </h2>
            <p className="mt-2 text-sm text-slate-600 leading-relaxed">
              {fueConSaldo
                ? "Tu solicitud quedó registrada en estado PENDIENTE. El equipo de administración/tesorería verificará tu saldo a favor" +
                  (resumenExitoSaldo!.montoComplemento > 0 ? " y el comprobante adjunto" : "") +
                  " antes de descontar el saldo y acreditar el pago del campamento."
                : "Tu pago quedó registrado como pendiente de verificación. El equipo de coordinación de tu etapa revisará el comprobante y actualizará tu saldo a la brevedad."}
            </p>
          </div>

          <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 text-left space-y-3">
            <span className="text-[11px] uppercase tracking-wider font-bold text-slate-400 block">
              {fueConSaldo ? "Detalle de la solicitud" : "Detalle del comprobante"}
            </span>
            {fueConSaldo && resumenExitoSaldo ? (
              <>
                <div className="text-sm font-bold text-slate-800">
                  {inscriptoPrincipal?.apellido}, {inscriptoPrincipal?.nombre} (
                  {inscriptoPrincipal?.etapa} · {inscriptoPrincipal?.destino})
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-slate-600">Saldo a favor a aplicar:</span>
                  <span className="font-bold text-emerald-700">
                    {formatPrecio(resumenExitoSaldo.montoSaldo)}
                  </span>
                </div>
                {resumenExitoSaldo.montoComplemento > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-600">
                      {resumenExitoSaldo.esEfectivo
                        ? "Complemento en efectivo:"
                        : "Transferencia complementaria:"}
                    </span>
                    <span className="font-bold text-sky-700">
                      {formatPrecio(resumenExitoSaldo.montoComplemento)}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="flex justify-between text-sm">
                  <span className="text-slate-600">
                    {inscriptoPrincipal?.apellido}, {inscriptoPrincipal?.nombre} ({inscriptoPrincipal?.etapa})
                  </span>
                  <span className="font-bold text-emerald-700">{formatPrecio(montoPrinValido)}</span>
                </div>
                {hermanos.map((h) => (
                  <div key={h.dni} className="flex justify-between text-sm">
                    <span className="text-slate-600">
                      {h.inscripto.apellido}, {h.inscripto.nombre} ({h.inscripto.etapa})
                    </span>
                    <span className="font-bold text-emerald-700">
                      {formatPrecio(Number(h.monto) || 0)}
                    </span>
                  </div>
                ))}
              </>
            )}
            <hr className="border-slate-200" />
            <div className="flex justify-between text-base font-black text-slate-900">
              <span>Total informado:</span>
              <span className="text-emerald-700">{formatPrecio(totalExito)}</span>
            </div>
          </div>

          <div className="pt-2">
            <Link
              href="/"
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-5 py-3 text-xs font-bold text-white shadow-xs hover:bg-[#009B4D] transition-colors"
            >
              <span>Volver a la página principal</span>
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ─── Formulario por pasos ────────────────────────────────────────────────────
  return (
    <div className="space-y-8">
      {/* ── PASO 1: Identificación del Participante ── */}
      <section className="rounded-3xl border border-slate-200 bg-white p-6 sm:p-7 shadow-xs space-y-4">
        <div className="flex items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-xs font-black text-emerald-800">
            1
          </span>
          <h2 className="text-base sm:text-lg font-bold text-slate-900">
            Identificación del Participante
          </h2>
        </div>

        {!confirmadoPrincipal ? (
          <form onSubmit={handleBuscarPrincipal} className="space-y-4 pt-1">
            <p className="text-xs text-slate-500">
              Ingresá el DNI del chico/a inscripto/a para ubicar su cuenta y saldo restante.
            </p>

            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  placeholder="DNI (sin puntos ni espacios)"
                  value={dniPrincipal}
                  onChange={(e) => setDniPrincipal(e.target.value.replace(/\D/g, ""))}
                  disabled={buscandoPrincipal || enviandoActivo}
                  maxLength={9}
                  className="w-full rounded-xl border border-slate-300 bg-white py-2.5 px-3.5 text-sm font-mono text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 disabled:bg-slate-50"
                />
              </div>
              <button
                type="submit"
                disabled={buscandoPrincipal || enviandoActivo || !dniPrincipal.trim()}
                className="flex items-center justify-center gap-2 rounded-xl bg-[#009B4D] px-5 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-[#007a3d] transition-all disabled:opacity-50 cursor-pointer"
              >
                {buscandoPrincipal ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Buscando…
                  </>
                ) : (
                  <>
                    <Search className="h-4 w-4" />
                    Consultar DNI
                  </>
                )}
              </button>
            </div>

            {errorPrincipal && (
              <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-500 mt-0.5" />
                <div className="space-y-1">
                  <p>{errorPrincipal}</p>
                  <p className="text-[11px] text-rose-600">
                    ¿Aún no te inscribiste?{" "}
                    <Link href="/campamento/inscripcion" className="font-bold underline hover:text-rose-900">
                      Hacé clic acá para completar el formulario
                    </Link>
                  </p>
                </div>
              </div>
            )}

            {inscriptoPrincipal && (
              <div className="rounded-2xl border border-emerald-300 bg-emerald-50/70 p-4.5 space-y-3 animate-in fade-in duration-200">
                <div className="flex items-start justify-between">
                  <div>
                    <span className="text-[11px] uppercase tracking-wider font-extrabold text-emerald-800">
                      Participante encontrado
                    </span>
                    <h3 className="text-base font-black text-slate-900">
                      {inscriptoPrincipal.nombre} {inscriptoPrincipal.apellido}
                    </h3>
                    <p className="text-xs text-slate-600">
                      {inscriptoPrincipal.etapa} · Destino:{" "}
                      <strong className="text-slate-800">{inscriptoPrincipal.destino}</strong>
                    </p>
                  </div>
                  <span className="rounded-full bg-emerald-200 px-2.5 py-0.5 text-xs font-bold text-emerald-900 font-mono">
                    DNI {inscriptoPrincipal.dni}
                  </span>
                </div>

                {renderAvisosParticipante(inscriptoPrincipal)}

                <div className="grid grid-cols-3 gap-2 rounded-xl bg-white p-3 text-center border border-emerald-200 shadow-2xs">
                  <div>
                    <span className="block text-[10px] text-slate-400 uppercase font-semibold">Tarifa</span>
                    <span className="text-xs sm:text-sm font-bold text-slate-700">
                      {formatPrecio(inscriptoPrincipal.tarifa)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] text-emerald-600 uppercase font-semibold">Abonado</span>
                    <span className="text-xs sm:text-sm font-bold text-emerald-700">
                      {formatPrecio(inscriptoPrincipal.totalAbonado)}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] text-amber-700 uppercase font-semibold">Saldo Restante</span>
                    <span className="text-xs sm:text-sm font-extrabold text-amber-800">
                      {inscriptoPrincipal.saldoPendiente === 0
                        ? "¡Completado!"
                        : formatPrecio(inscriptoPrincipal.saldoPendiente)}
                    </span>
                  </div>
                </div>

                <div className="pt-1 flex items-center justify-between">
                  <p className="text-xs text-emerald-950 font-medium">
                    ¿Confirmás que sos <strong>{inscriptoPrincipal.nombre} {inscriptoPrincipal.apellido}</strong>?
                  </p>
                  <button
                    type="button"
                    onClick={handleConfirmarPrincipal}
                    className="flex items-center gap-1.5 rounded-xl bg-[#009B4D] px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-[#007a3d] transition-colors cursor-pointer"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Sí, continuar</span>
                  </button>
                </div>
              </div>
            )}
          </form>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-2xl border border-emerald-300 bg-emerald-50/60 p-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white font-black text-sm">
                  ✓
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    {inscriptoPrincipal?.apellido}, {inscriptoPrincipal?.nombre}
                  </h3>
                  <p className="text-xs text-slate-600">
                    {inscriptoPrincipal?.etapa} (DNI {inscriptoPrincipal?.dni}) · Saldo pendiente:{" "}
                    <strong className="text-amber-800 font-bold">
                      {formatPrecio(inscriptoPrincipal?.saldoPendiente || 0)}
                    </strong>
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={enviandoActivo}
                onClick={() => {
                  setConfirmadoPrincipal(false);
                  setDisponibilidadSaldo(null);
                  setMontoBecaFondoEtapa(0);
                  setUsarSaldoFavor(false);
                  setMontoSaldoAplicar("");
                  setIncluirComplementoSaldo(true);
                }}
                className="text-xs font-semibold text-slate-500 hover:text-slate-800 underline disabled:opacity-40 cursor-pointer"
              >
                Cambiar
              </button>
            </div>

            {inscriptoPrincipal && renderAvisosParticipante(inscriptoPrincipal)}

            {montoBecaFondoEtapa > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5 text-xs text-indigo-950 shadow-2xs">
                <span className="font-bold text-indigo-900">🤝 Beca / Fondo de etapa</span>
                <span className="font-black text-indigo-900">
                  -{formatPrecio(montoBecaFondoEtapa)} descontado
                </span>
              </div>
            )}

            {disponibilidadSaldo && disponibilidadSaldo.solicitudesPendientes.length > 0 && (
              <div className="flex items-start gap-2.5 rounded-xl border border-emerald-300 bg-emerald-50 p-3.5 text-xs text-emerald-950 shadow-2xs">
                <Clock className="h-4 w-4 shrink-0 text-emerald-700 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold text-emerald-900">
                    Tenés {disponibilidadSaldo.solicitudesPendientes.length} solicitud(es) de uso de
                    saldo a favor en revisión por{" "}
                    {formatPrecio(disponibilidadSaldo.montoSaldoPendienteTotal)}
                  </p>
                  <p className="text-emerald-800 leading-relaxed">
                    El descuento del saldo y la acreditación del pago se aplicarán una vez que
                    administración/tesorería la apruebe. No es necesario volver a enviarla.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── PASO 2: Opción Hermanos (hasta 6 participantes totales) ── */}
      {confirmadoPrincipal && (
        <section className="rounded-3xl border border-slate-200 bg-white p-6 sm:p-7 shadow-xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-xs font-black text-emerald-800">
                2
              </span>
              <h2 className="text-base sm:text-lg font-bold text-slate-900">
                ¿La transferencia incluye a otros/as hermanos/as?
              </h2>
            </div>

            <div className="flex items-center gap-2">
              <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                {1 + hermanos.length}/{MAX_PARTICIPANTES_POR_PAGO} participantes
              </span>
              {hermanos.length > 0 && !mostrarBuscarHermano && !limiteParticipantesAlcanzado && (
                <button
                  type="button"
                  disabled={enviandoActivo}
                  onClick={() => setMostrarBuscarHermano(true)}
                  className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:border-emerald-400 hover:text-emerald-800 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <UserPlus className="h-3.5 w-3.5 text-emerald-700" />
                  <span>Agregar otro/a hermano/a</span>
                </button>
              )}
            </div>
          </div>

          {hermanos.length > 0 && (
            <div className="space-y-3">
              {hermanos.map((h, idx) => (
                <div key={h.dni} className="space-y-2">
                  <div className="flex items-center justify-between rounded-2xl border border-sky-300 bg-sky-50/60 p-4">
                    <div className="flex items-center gap-3">
                      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-600 text-white font-black text-xs">
                        {idx + 1}
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">
                          {h.inscripto.apellido}, {h.inscripto.nombre}
                        </h3>
                        <p className="text-xs text-slate-600">
                          {h.inscripto.etapa} (DNI {h.inscripto.dni}) · Saldo pendiente:{" "}
                          <strong className="text-amber-800 font-bold">
                            {formatPrecio(h.inscripto.saldoPendiente)}
                          </strong>
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={enviandoActivo}
                      onClick={() => handleQuitarHermano(h.dni)}
                      className="flex items-center gap-1 text-xs text-rose-600 hover:text-rose-800 font-medium disabled:opacity-40 cursor-pointer"
                      title="Quitar hermano/a"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Quitar</span>
                    </button>
                  </div>
                  {renderAvisosParticipante(h.inscripto)}
                </div>
              ))}
            </div>
          )}

          {limiteParticipantesAlcanzado && (
            <p className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-600">
              Se alcanzó el límite máximo de {MAX_PARTICIPANTES_POR_PAGO} participantes por envío. Si necesitás informar más integrantes, realizá un segundo envío con el mismo comprobante aclarando en observaciones.
            </p>
          )}

          {hermanos.length === 0 && !mostrarBuscarHermano && (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 p-4 flex flex-col sm:flex-row items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-xs text-slate-600 text-center sm:text-left">
                <Users className="h-4 w-4 text-slate-400 shrink-0" />
                <span>
                  Si hiciste una única transferencia bancaria para dos o más hermanos/as (hasta {MAX_PARTICIPANTES_POR_PAGO} participantes), podés vincularlos ahora.
                </span>
              </div>
              <button
                type="button"
                disabled={enviandoActivo}
                onClick={() => setMostrarBuscarHermano(true)}
                className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:border-emerald-400 hover:text-emerald-800 transition-colors disabled:opacity-50 cursor-pointer shrink-0"
              >
                <UserPlus className="h-3.5 w-3.5 text-emerald-700" />
                <span>Agregar hermano/a</span>
              </button>
            </div>
          )}

          {mostrarBuscarHermano && !limiteParticipantesAlcanzado && (
            <form onSubmit={handleBuscarHermano} className="space-y-4 rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  DNI del Hermano/a
                </span>
                <button
                  type="button"
                  disabled={buscandoHermano || enviandoActivo}
                  onClick={() => {
                    setMostrarBuscarHermano(false);
                    setHermanoEncontrado(null);
                    setErrorHermano(null);
                    setDniHermano("");
                  }}
                  className="text-xs text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  placeholder="DNI del hermano/a"
                  value={dniHermano}
                  onChange={(e) => setDniHermano(e.target.value.replace(/\D/g, ""))}
                  disabled={buscandoHermano || enviandoActivo}
                  maxLength={9}
                  className="w-full rounded-xl border border-slate-300 bg-white py-2 px-3.5 text-sm font-mono text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 disabled:bg-slate-50"
                />
                <button
                  type="submit"
                  disabled={buscandoHermano || enviandoActivo || !dniHermano.trim()}
                  className="flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-[#009B4D] transition-all disabled:opacity-50 cursor-pointer"
                >
                  {buscandoHermano ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                  <span>Buscar</span>
                </button>
              </div>

              {errorHermano && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  <span>{errorHermano}</span>
                </div>
              )}

              {hermanoEncontrado && (
                <div className="rounded-xl border border-emerald-300 bg-white p-3.5 space-y-3">
                  <div className="flex justify-between items-start">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">
                        {hermanoEncontrado.nombre} {hermanoEncontrado.apellido}
                      </h4>
                      <p className="text-xs text-slate-500">
                        {hermanoEncontrado.etapa} · Saldo pendiente:{" "}
                        <strong className="text-amber-800 font-bold">
                          {formatPrecio(hermanoEncontrado.saldoPendiente)}
                        </strong>
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={enviandoActivo}
                      onClick={() => handleAgregarHermano(hermanoEncontrado)}
                      className="rounded-xl bg-[#009B4D] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#007a3d] disabled:opacity-50 cursor-pointer"
                    >
                      Confirmar y agregar
                    </button>
                  </div>

                  {renderAvisosParticipante(hermanoEncontrado)}
                </div>
              )}
            </form>
          )}
        </section>
      )}

      {/* ── PASO 3 & 4: Saldo a Favor, Monto, Datos Bancarios y Comprobante ── */}
      {confirmadoPrincipal && inscriptoPrincipal && (
        <form onSubmit={handleSubmitFinal} className="space-y-8 animate-in fade-in duration-300">
          {/* ── Opción Saldo a Favor (visible solo si el participante confirmado posee saldo aplicable) ── */}
          {cargandoSaldo && (
            <div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600" />
              <span>Verificando si tenés saldo a favor aplicable…</span>
            </div>
          )}

          {!cargandoSaldo &&
            disponibilidadSaldo?.tieneSaldoDisponible &&
            deudaVigentePrincipal > 0 && (
              <section className="rounded-3xl border-2 border-emerald-300 bg-emerald-50/50 p-6 sm:p-7 shadow-xs space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-600 text-white">
                      <Wallet className="h-4 w-4" />
                    </span>
                    <div>
                      <h2 className="text-base sm:text-lg font-bold text-slate-900">
                        Saldo a favor disponible
                      </h2>
                      <p className="text-xs text-emerald-900">
                        Podés aplicar hasta{" "}
                        <strong>{formatPrecio(disponibilidadSaldo.saldoAplicableMaximo)}</strong> a
                        la cuota de Campamento {inscriptoPrincipal.destino} (adeudado:{" "}
                        {formatPrecio(deudaVigentePrincipal)}).
                      </p>
                    </div>
                  </div>
                </div>

                {hermanos.length > 0 ? (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                    El uso de saldo a favor se solicita de forma individual por participante. Quitá
                    los hermanos/as del paso 2 si querés aplicar el saldo a favor en este envío.
                  </p>
                ) : (
                  <div className="space-y-4">
                    <label className="flex items-center gap-3 rounded-2xl border border-emerald-200 bg-white p-4 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={usarSaldoFavor}
                        onChange={(e) => handleToggleUsarSaldoFavor(e.target.checked)}
                        disabled={enviandoActivo}
                        className="h-5 w-5 rounded-md border-slate-300 text-[#009B4D] focus:ring-[#009B4D] cursor-pointer"
                      />
                      <span className="text-sm font-bold text-slate-900">
                        ¿Querés usar tu saldo a favor en este pago?
                      </span>
                    </label>

                    {usarSaldoActivo && desgloseSaldo && (
                      <div className="rounded-2xl border border-emerald-200 bg-white p-4 sm:p-5 space-y-4 animate-in fade-in duration-200">
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="block text-xs font-bold text-slate-700">
                              ¿Cuánto saldo a favor querés aplicar? ($) *
                            </label>
                            {montoSaldoAplicar !==
                              String(disponibilidadSaldo.saldoAplicableMaximo) && (
                              <button
                                type="button"
                                disabled={enviandoActivo}
                                onClick={() =>
                                  handleCambiarMontoSaldo(
                                    String(disponibilidadSaldo.saldoAplicableMaximo),
                                  )
                                }
                                className="rounded-lg bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800 hover:bg-emerald-200 cursor-pointer"
                              >
                                Usar máximo ({formatPrecio(disponibilidadSaldo.saldoAplicableMaximo)})
                              </button>
                            )}
                          </div>
                          <input
                            type="number"
                            min="1"
                            max={disponibilidadSaldo.saldoAplicableMaximo}
                            step="1"
                            required
                            disabled={enviandoActivo}
                            value={montoSaldoAplicar}
                            onChange={(e) => handleCambiarMontoSaldo(e.target.value)}
                            className="w-full rounded-xl border border-emerald-300 bg-white py-2 px-3.5 text-sm font-bold text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20"
                          />
                          <p className="mt-1 text-[11px] text-slate-500">
                            Podés aplicar todo el saldo aplicable o una parte (números enteros).
                          </p>
                        </div>

                        {/* Resumen automático del remanente */}
                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-1.5 text-xs">
                          <div className="flex justify-between text-slate-600">
                            <span>Adeudado del campamento ({inscriptoPrincipal.destino}):</span>
                            <span className="font-bold text-slate-800">
                              {formatPrecio(deudaVigentePrincipal)}
                            </span>
                          </div>
                          <div className="flex justify-between text-emerald-700">
                            <span>Saldo a favor a aplicar:</span>
                            <span className="font-bold">-{formatPrecio(montoSaldoValido)}</span>
                          </div>
                          <hr className="border-slate-200" />
                          <div className="flex justify-between text-sm font-black text-slate-900">
                            <span>Remanente restante del campamento:</span>
                            <span
                              className={
                                desgloseSaldo.montoComplementoRecomendado === 0
                                  ? "text-emerald-700"
                                  : "text-amber-800"
                              }
                            >
                              {formatPrecio(desgloseSaldo.montoComplementoRecomendado)}
                            </span>
                          </div>
                        </div>

                        {desgloseSaldo.montoComplementoRecomendado === 0 ? (
                          <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-semibold text-emerald-900">
                            ¡Tu saldo a favor cubre el 100% de la deuda restante! No necesitás
                            realizar transferencia ni adjuntar comprobante.
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <p className="text-xs font-bold text-slate-700">
                              ¿Cómo querés enviar el remanente de{" "}
                              {formatPrecio(desgloseSaldo.montoComplementoRecomendado)}?
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <button
                                type="button"
                                disabled={enviandoActivo}
                                onClick={() => {
                                  setIncluirComplementoSaldo(true);
                                  setMontoPrincipal(
                                    String(desgloseSaldo.montoComplementoRecomendado),
                                  );
                                }}
                                className={`rounded-xl border px-3 py-2.5 text-left text-xs font-bold transition-colors cursor-pointer ${
                                  incluirComplementoSaldo
                                    ? "border-emerald-600 bg-emerald-50 text-emerald-900"
                                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                                }`}
                              >
                                Pagar remanente ahora (transferencia o efectivo)
                              </button>
                              <button
                                type="button"
                                disabled={enviandoActivo}
                                onClick={() => {
                                  setIncluirComplementoSaldo(false);
                                  setMontoPrincipal("0");
                                  setEsEfectivo(false);
                                  setRecibidoPor("");
                                  setComprobante(null);
                                  setErrorArchivo(null);
                                }}
                                className={`rounded-xl border px-3 py-2.5 text-left text-xs font-bold transition-colors cursor-pointer ${
                                  !incluirComplementoSaldo
                                    ? "border-emerald-600 bg-emerald-50 text-emerald-900"
                                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                                }`}
                              >
                                Solicitar solo el uso del saldo por ahora (sin comprobante)
                              </button>
                            </div>
                          </div>
                        )}

                        <p className="text-[11px] text-slate-500 leading-relaxed">
                          ℹ️ Por seguridad contable, el saldo no se descuenta de forma inmediata: tu
                          solicitud ingresa en estado <strong>PENDIENTE</strong> hasta que
                          administración/tesorería la verifique y apruebe.
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

          {(!usarSaldoActivo || incluirComplementoSaldo) && (
            <>
              <section className="rounded-3xl border border-slate-200 bg-white p-6 sm:p-7 shadow-xs space-y-4">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-xs font-black text-emerald-800">
                    💵
                  </span>
                  <h2 className="text-base sm:text-lg font-bold text-slate-900">
                    {usarSaldoActivo ? "Forma de pago del remanente" : "Forma de pago"}
                  </h2>
                </div>

                <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                  <label className="flex items-center gap-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={esEfectivo}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setEsEfectivo(checked);
                        if (!checked) setRecibidoPor("");
                      }}
                      disabled={enviandoActivo}
                      className="h-5 w-5 rounded-md border-slate-300 text-[#009B4D] focus:ring-[#009B4D] cursor-pointer"
                    />
                    <span className="text-sm font-semibold text-slate-800">
                      ¿Es pago en efectivo?
                    </span>
                  </label>

                  {esEfectivo && (
                    <div className="pt-2 border-t border-slate-200/80 space-y-1.5 animate-in fade-in duration-200">
                      <label className="block text-xs font-semibold text-slate-700">
                        ¿Quién recibió el dinero? <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={120}
                        placeholder="Ej: Facu, Vasco, Juampi, Facu Rojas..."
                        value={recibidoPor}
                        onChange={(e) => setRecibidoPor(e.target.value)}
                        disabled={enviandoActivo}
                        className="w-full rounded-xl border border-slate-300 bg-white py-2 px-3.5 text-sm text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20"
                      />
                      <p className="text-xs text-slate-500">
                        Escribí el nombre de la persona que recibió el dinero en mano.
                      </p>
                    </div>
                  )}
                </div>
              </section>

              <section className="space-y-2">
                {esEfectivo ? (
                  <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 sm:p-5 shadow-xs space-y-2">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-emerald-800">
                      💵 Pago en efectivo
                    </h3>
                    <p className="text-sm text-slate-700 leading-relaxed">
                      Entregá el dinero en mano a{" "}
                      <strong className="text-slate-900">
                        {recibidoPor.trim() || "quien recibió el dinero"}
                      </strong>{" "}
                      y solicitá el recibo o papel entregado como constancia.
                    </p>
                    <p className="text-xs text-slate-500">
                      A continuación deberás adjuntar una foto nítida de dicho recibo en papel para que coordinación audite y apruebe el pago.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center gap-2 px-1">
                      <HelpCircle className="h-4 w-4 text-emerald-700" />
                      <span className="text-xs font-semibold text-slate-600">
                        Verificá que la transferencia se haya realizado a la cuenta oficial de los campamentos:
                      </span>
                    </div>
                    <BankCardCampamento />
                  </>
                )}
              </section>

              {/* Paso 3: Asignación de Montos Enteros */}
              <section className="rounded-3xl border border-slate-200 bg-white p-6 sm:p-7 shadow-xs space-y-4">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-xs font-black text-emerald-800">
                    3
                  </span>
                  <h2 className="text-base sm:text-lg font-bold text-slate-900">
                    {usarSaldoActivo
                      ? esEfectivo
                        ? "Monto complementario en efectivo"
                        : "Monto de la transferencia complementaria"
                      : esEfectivo
                        ? "Monto abonado en efectivo"
                        : "Monto transferido"}
                  </h2>
                </div>

                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      {usarSaldoActivo
                        ? `Remanente a abonar para ${inscriptoPrincipal.nombre} ${inscriptoPrincipal.apellido} ($) *`
                        : `Monto a imputar a ${inscriptoPrincipal.nombre} ${inscriptoPrincipal.apellido} ($) *`}
                    </label>
                    <div className="relative">
                      <input
                        type="number"
                        min="1"
                        max={
                          usarSaldoActivo
                            ? Math.max(1, deudaVigentePrincipal - montoSaldoValido)
                            : MAX_MONTO_PARTICIPANTE
                        }
                        step="1"
                        required
                        disabled={enviandoActivo}
                        value={montoPrincipal}
                        onChange={(e) => setMontoPrincipal(e.target.value)}
                        placeholder={`Saldo restante: ${
                          usarSaldoActivo
                            ? Math.max(0, deudaVigentePrincipal - montoSaldoValido)
                            : inscriptoPrincipal.saldoPendiente
                        }`}
                        className="w-full rounded-xl border border-slate-300 bg-white py-2 px-3.5 text-sm font-bold text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 disabled:bg-slate-50"
                      />
                      {!usarSaldoActivo &&
                        inscriptoPrincipal.saldoPendiente > 0 &&
                        montoPrincipal !== String(Math.trunc(inscriptoPrincipal.saldoPendiente)) && (
                          <button
                            type="button"
                            disabled={enviandoActivo}
                            onClick={() =>
                              setMontoPrincipal(
                                String(Math.trunc(inscriptoPrincipal.saldoPendiente)),
                              )
                            }
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800 hover:bg-emerald-200 disabled:opacity-50 cursor-pointer"
                          >
                            Saldar total
                          </button>
                        )}
                      {usarSaldoActivo &&
                        desgloseSaldo &&
                        desgloseSaldo.montoComplementoRecomendado > 0 &&
                        montoPrincipal !== String(desgloseSaldo.montoComplementoRecomendado) && (
                          <button
                            type="button"
                            disabled={enviandoActivo}
                            onClick={() =>
                              setMontoPrincipal(String(desgloseSaldo.montoComplementoRecomendado))
                            }
                            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800 hover:bg-emerald-200 disabled:opacity-50 cursor-pointer"
                          >
                            Completar remanente
                          </button>
                        )}
                    </div>
                  </div>

                  {!usarSaldoActivo &&
                    hermanos.map((h) => (
                      <div key={h.dni}>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-xs font-semibold text-slate-700">
                            Monto a imputar a su hermano/a {h.inscripto.nombre}{" "}
                            {h.inscripto.apellido} ($) *
                          </label>
                          <button
                            type="button"
                            disabled={enviandoActivo}
                            onClick={() => handleQuitarHermano(h.dni)}
                            className="text-[11px] text-rose-600 hover:text-rose-800 font-medium disabled:opacity-40 cursor-pointer"
                          >
                            Quitar
                          </button>
                        </div>
                        <div className="relative">
                          <input
                            type="number"
                            min="1"
                            max={MAX_MONTO_PARTICIPANTE}
                            step="1"
                            required
                            disabled={enviandoActivo}
                            value={h.monto}
                            onChange={(e) => handleActualizarMontoHermano(h.dni, e.target.value)}
                            placeholder={`Saldo restante: ${h.inscripto.saldoPendiente}`}
                            className="w-full rounded-xl border border-slate-300 bg-white py-2 px-3.5 text-sm font-bold text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 disabled:bg-slate-50"
                          />
                          {h.inscripto.saldoPendiente > 0 &&
                            h.monto !== String(Math.trunc(h.inscripto.saldoPendiente)) && (
                              <button
                                type="button"
                                disabled={enviandoActivo}
                                onClick={() =>
                                  handleActualizarMontoHermano(
                                    h.dni,
                                    String(Math.trunc(h.inscripto.saldoPendiente)),
                                  )
                                }
                                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg bg-sky-100 px-2 py-0.5 text-[11px] font-bold text-sky-800 hover:bg-sky-200 disabled:opacity-50 cursor-pointer"
                              >
                                Saldar total
                              </button>
                            )}
                        </div>
                      </div>
                    ))}

                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 flex items-center justify-between text-xs sm:text-sm">
                    <span className="font-semibold text-slate-700">
                      {usarSaldoActivo
                        ? "Total combinado (saldo + remanente):"
                        : esEfectivo
                          ? "Monto total en efectivo:"
                          : "Monto total de la transferencia:"}
                    </span>
                    <span className="text-base font-extrabold text-emerald-700">
                      {formatPrecio(totalCombinadoSaldo)}
                    </span>
                  </div>
                </div>
              </section>
            </>
          )}

          {/* Paso 4: Comprobante (solo si corresponde) y Envío */}
          <section className="rounded-3xl border border-slate-200 bg-white p-6 sm:p-7 shadow-xs space-y-4">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-100 text-xs font-black text-emerald-800">
                4
              </span>
              <h2 className="text-base sm:text-lg font-bold text-slate-900">
                {!requiereComprobanteActual
                  ? "Contacto y Confirmación de Solicitud"
                  : esEfectivo
                    ? "Foto del recibo y Envío"
                    : "Comprobante y Envío"}
              </h2>
            </div>

            <div className="space-y-4">
              {requiereComprobanteActual && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {esEfectivo
                      ? "Foto del recibo en papel entregado (JPG, PNG, WEBP o PDF · máx. 10 MB) *"
                      : "Adjuntar Comprobante (JPG, PNG, WEBP o PDF · máx. 10 MB) *"}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      required
                      disabled={enviandoActivo}
                      accept={ACCEPT_COMPROBANTE}
                      onChange={handleSeleccionarArchivo}
                      className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-bold file:bg-emerald-100 file:text-emerald-800 hover:file:bg-emerald-200 disabled:opacity-50 cursor-pointer"
                    />
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Formatos soportados: JPG, JPEG, PNG, WEBP o PDF (hasta 10 MB).
                  </p>

                  {errorArchivo && (
                    <p className="mt-1.5 flex items-center gap-1.5 text-xs font-medium text-rose-700">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                      <span>{errorArchivo}</span>
                    </p>
                  )}

                  {comprobante && !errorArchivo && (
                    <p className="mt-1.5 text-[11px] text-emerald-700 flex items-center gap-1 font-medium">
                      <FileCheck className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        Archivo listo: <strong>{comprobante.name}</strong> (
                        {formatTamanoArchivo(comprobante.size)})
                      </span>
                    </p>
                  )}
                </div>
              )}

              <div>
                <label htmlFor="contacto-tel" className="block text-xs font-semibold text-slate-700 mb-1">
                  Teléfono / WhatsApp de contacto{" "}
                  <span className="text-slate-400 font-normal">(recomendado)</span>
                </label>
                <input
                  id="contacto-tel"
                  type="text"
                  maxLength={80}
                  disabled={enviandoActivo}
                  placeholder="Ej: 299 1234567 (Mamá de Juan)"
                  value={telefono}
                  onChange={(e) => setTelefono(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white py-2 px-3.5 text-sm text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 disabled:bg-slate-50"
                />
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Para que el coordinador/a pueda contactarte directamente ante cualquier duda.
                </p>
              </div>

              <div>
                <label htmlFor="obs-text" className="block text-xs font-semibold text-slate-700 mb-1">
                  Aclaraciones / Observaciones{" "}
                  <span className="text-slate-400 font-normal">(opcional)</span>
                </label>
                <textarea
                  id="obs-text"
                  rows={2}
                  maxLength={500}
                  disabled={enviandoActivo}
                  value={observaciones}
                  onChange={(e) => setObservaciones(e.target.value)}
                  placeholder="Ej: Cuota 1 de 2, transferido desde la cuenta del abuelo..."
                  className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-xs text-slate-900 shadow-2xs focus:border-[#009B4D] focus:outline-none focus:ring-2 focus:ring-[#009B4D]/20 resize-none disabled:bg-slate-50"
                />
              </div>

              {faseEnvio !== "idle" && (
                <div className="flex items-center gap-2.5 rounded-xl border border-sky-200 bg-sky-50 p-3 text-xs font-medium text-sky-900">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-700" />
                  <span>
                    {!requiereComprobanteActual
                      ? "Registrando solicitud de aplicación de saldo a favor…"
                      : faseEnvio === "preparando"
                        ? "Paso 1/3 · Validando datos y autorizando subida segura…"
                        : faseEnvio === "subiendo"
                          ? "Paso 2/3 · Subiendo comprobante de forma directa al almacenamiento…"
                          : "Paso 3/3 · Verificando integridad del archivo y registrando pago…"}
                  </span>
                </div>
              )}

              {errorEnvio && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-500 mt-0.5" />
                  <span>{errorEnvio}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={
                  enviandoActivo ||
                  totalCombinadoSaldo <= 0 ||
                  (requiereComprobanteActual && (!comprobante || Boolean(errorArchivo)))
                }
                className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[#009B4D] py-3.5 text-sm font-bold text-white shadow-lg shadow-emerald-700/20 hover:bg-[#007a3d] transition-all disabled:opacity-50 cursor-pointer"
              >
                {enviandoActivo ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>
                      {!requiereComprobanteActual
                        ? "Enviando solicitud…"
                        : faseEnvio === "preparando"
                          ? "Autorizando envío…"
                          : faseEnvio === "subiendo"
                            ? "Subiendo comprobante…"
                            : "Confirmando pago…"}
                    </span>
                  </>
                ) : usarSaldoActivo ? (
                  <>
                    <Wallet className="h-4 w-4" />
                    <span>
                      {requiereComprobanteActual
                        ? `Solicitar Pago con Saldo + Remanente (${formatPrecio(totalCombinadoSaldo)})`
                        : `Solicitar Aplicación de Saldo (${formatPrecio(montoSaldoValido)})`}
                    </span>
                  </>
                ) : (
                  <>
                    <Upload className="h-4 w-4" />
                    <span>Informar Pago ({formatPrecio(montoTotalTransferido)})</span>
                  </>
                )}
              </button>
            </div>
          </section>
        </form>
      )}
    </div>
  );
}
