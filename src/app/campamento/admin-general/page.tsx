import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { verificarAdminGeneralSession } from "@/app/campamento/actions/admin-general-auth";
import { obtenerDatosAdminGeneral } from "@/app/campamento/actions/admin-general-actions";
import { listarGaleriasComprobantesAction } from "@/app/campamento/actions/galerias-privadas";
import {
  obtenerSaldosAdminGeneralAction,
  obtenerSolicitudesPagoSaldoAdminGeneralAction,
} from "@/app/campamento/actions/saldos-actions";
import { obtenerFondosEtapaAdminGeneralAction } from "@/app/campamento/actions/fondos-etapa-actions";
import AdminGeneralDashboard from "@/components/campamento/admin-general/AdminGeneralDashboard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Administración General · Campamentos 2027 | CamReVoc",
  description:
    "Panel general de consulta consolidada y exportación contable para Campamentos 2027 (Junín y Regina).",
  robots: { index: false, follow: false },
};

export default async function AdminGeneralPage() {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    redirect("/campamento/admin-general/login");
  }

  const [datosRes, galeriasRes, saldosRes, solicitudesSaldoRes, fondosEtapaRes] = await Promise.all([
    obtenerDatosAdminGeneral(),
    listarGaleriasComprobantesAction(),
    obtenerSaldosAdminGeneralAction(),
    obtenerSolicitudesPagoSaldoAdminGeneralAction(),
    obtenerFondosEtapaAdminGeneralAction(),
  ]);

  const { ok, inscriptos, inscriptosBaja, metricas, error } = datosRes;

  if (!ok || !inscriptos || !metricas) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
        <div className="w-full max-w-md space-y-3 rounded-3xl border border-rose-200 bg-white p-6 text-center shadow-lg">
          <h2 className="text-lg font-bold text-rose-900">
            Error al cargar el panel general
          </h2>
          <p className="text-xs text-slate-600">
            {error || "No se pudieron obtener los datos de Campamentos."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <AdminGeneralDashboard
      inscriptos={inscriptos}
      inscriptosBaja={inscriptosBaja || []}
      metricas={metricas}
      galerias={galeriasRes.galerias || []}
      saldosResumenes={saldosRes.ok ? saldosRes.resumenes || [] : []}
      saldosTotales={saldosRes.ok ? saldosRes.totalesGlobales : undefined}
      saldosMigracionPendiente={Boolean(saldosRes.migracionPendiente)}
      saldosError={!saldosRes.ok ? saldosRes.error || "Error al cargar los saldos a favor." : null}
      saldosErrorTipo={!saldosRes.ok ? saldosRes.errorTipo || "INESPERADO" : null}
      solicitudesSaldo={solicitudesSaldoRes.ok ? solicitudesSaldoRes.solicitudes || [] : []}
      solicitudesSaldoMigracionPendiente={Boolean(solicitudesSaldoRes.migracionPendiente)}
      solicitudesSaldoError={
        !solicitudesSaldoRes.ok
          ? solicitudesSaldoRes.error || "Error al cargar las solicitudes de saldo."
          : null
      }
      solicitudesSaldoErrorTipo={
        !solicitudesSaldoRes.ok ? solicitudesSaldoRes.errorTipo || "INESPERADO" : null
      }
      fondosResumenesPorEtapa={fondosEtapaRes.ok ? fondosEtapaRes.resumenesPorEtapa : []}
      fondosMovimientos={fondosEtapaRes.ok ? fondosEtapaRes.movimientos : []}
      fondosPagosConExcedente={
        fondosEtapaRes.ok ? fondosEtapaRes.pagosPendientesConExcedente : []
      }
      fondosSaldoTotalGlobal={
        fondosEtapaRes.ok ? fondosEtapaRes.saldoDisponibleTotalGlobal : 0
      }
      fondosMigracionPendiente={Boolean(fondosEtapaRes.migracionPendiente)}
      fondosError={
        !fondosEtapaRes.ok
          ? fondosEtapaRes.error || "Error al cargar los fondos de etapa."
          : null
      }
      fondosErrorTipo={!fondosEtapaRes.ok ? fondosEtapaRes.errorTipo || "INESPERADO" : null}
    />
  );
}
