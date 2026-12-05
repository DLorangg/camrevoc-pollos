import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { verificarAdminGeneralSession } from "@/app/campamento/actions/admin-general-auth";
import RaviolesAdminLoginForm from "@/components/ravioles/admin/RaviolesAdminLoginForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Acceso Administración · Ravioles | CamReVoc",
  robots: { index: false, follow: false },
};

export default async function RaviolesAdminLoginPage() {
  const isAuth = await verificarAdminGeneralSession();
  if (isAuth) {
    redirect("/ravioles/admin");
  }
  return <RaviolesAdminLoginForm />;
}
