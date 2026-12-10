import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { verificarAdminGeneralSession } from "@/app/campamento/actions/admin-general-auth";
import { obtenerDashboardRaviolesAction } from "@/app/ravioles/actions/admin-actions";
import RaviolesAdminDashboard from "@/components/ravioles/admin/RaviolesAdminDashboard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Administración · Venta de Ravioles | CamReVoc",
  description:
    "Panel protegido de administración, aprobación con acreditación de saldos y retiro de cajas de ravioles.",
  robots: { index: false, follow: false },
};

export default async function RaviolesAdminPage() {
  const isAuth = await verificarAdminGeneralSession();
  if (!isAuth) {
    redirect("/ravioles/admin/login");
  }

  const data = await obtenerDashboardRaviolesAction();
  if (!data.ok) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
        <div className="w-full max-w-md space-y-3 rounded-3xl border border-rose-200 bg-white p-6 text-center shadow-lg">
          <h2 className="text-lg font-bold text-rose-900">Error al cargar el panel de Ravioles</h2>
          <p className="text-xs text-slate-600">
            {data.error || "No se pudieron obtener los datos de pedidos."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <RaviolesAdminDashboard
      pedidos={data.pedidos}
      personas={data.personas}
      historialMovimientos={data.historialMovimientos}
      metricas={data.metricas}
      migracionPendiente={Boolean(data.migracionPendiente)}
    />
  );
}
