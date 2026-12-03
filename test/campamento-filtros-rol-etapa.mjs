import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

console.log("==========================================================================");
console.log("SUITE DE PRUEBAS — FILTROS DE INSCRIPTOS/ANIMADORES POR ETAPA Y ROL");
console.log("==========================================================================\n");

const projectRoot = process.cwd();

let mockCampaSession = null;
let mockAdminGeneralAuth = false;

const sampleInscriptos = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    created_at: "2026-04-01T10:00:00.000Z",
    apellido: "Gómez",
    nombre: "Lucía",
    dni: "40000001",
    etapa: "1ra Etapa",
    rol: "ANIMADOR",
    destino: "Junín",
    tarifa: 550000,
    dificultad_pago: false,
    regimen_alimentario: "Omnívoro",
    detalle_alimentario: null,
    quiere_aportar: false,
    contacto_donacion: null,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    created_at: "2026-04-01T10:05:00.000Z",
    apellido: "Martínez",
    nombre: "Bruno",
    dni: "40000002",
    etapa: "1ra Etapa",
    rol: "CRVQUISTA",
    destino: "Junín",
    tarifa: 550000,
    dificultad_pago: false,
    regimen_alimentario: "Omnívoro",
    detalle_alimentario: null,
    quiere_aportar: false,
    contacto_donacion: null,
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    created_at: "2026-04-01T10:10:00.000Z",
    apellido: "Pérez",
    nombre: "Camila",
    dni: "40000003",
    etapa: "2da Etapa",
    rol: "COORDINADOR",
    destino: "Junín",
    tarifa: 550000,
    dificultad_pago: false,
    regimen_alimentario: "Omnívoro",
    detalle_alimentario: null,
    quiere_aportar: false,
    contacto_donacion: null,
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    created_at: "2026-04-01T10:15:00.000Z",
    apellido: "Sosa",
    nombre: "Tomás",
    dni: "40000004",
    etapa: "4ta Etapa",
    rol: "ANIMADOR",
    destino: "Regina",
    tarifa: 200000,
    dificultad_pago: false,
    regimen_alimentario: "Omnívoro",
    detalle_alimentario: null,
    quiere_aportar: false,
    contacto_donacion: null,
  },
];

function createQueryBuilder(table) {
  const filters = [];
  const builder = {
    select() {
      return builder;
    },
    eq(col, val) {
      filters.push((row) => row[col] === val);
      return builder;
    },
    in(col, vals) {
      filters.push((row) => vals.includes(row[col]));
      return builder;
    },
    ilike(col, pattern) {
      const prefix = String(pattern).replace(/%$/, "").toLowerCase();
      filters.push((row) => String(row[col] ?? "").toLowerCase().startsWith(prefix));
      return builder;
    },
    order() {
      return builder;
    },
    then(resolve, reject) {
      const source = table === "inscriptos" ? sampleInscriptos : [];
      const filtered = source.filter((row) => filters.every((fn) => fn(row)));
      return Promise.resolve({ data: filtered, error: null }).then(resolve, reject);
    },
  };
  return builder;
}

globalThis.__MOCK_GET_CAMPA_SESSION__ = async () => mockCampaSession;
globalThis.__MOCK_VERIFICAR_ADMIN_GENERAL__ = async () => mockAdminGeneralAuth;
globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__ = () => ({
  from(table) {
    return createQueryBuilder(table);
  },
});

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/cache") {
      return { url: "mock:next-cache", shortCircuit: true };
    }
    if (specifier === "@/lib/supabase/campamento") {
      return { url: "mock:supabase-campamento", shortCircuit: true };
    }
    if (specifier === "./coordinacion-auth") {
      return { url: "mock:coordinacion-auth", shortCircuit: true };
    }
    if (specifier === "./admin-general-auth") {
      return { url: "mock:admin-general-auth", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const targetPath = path.join(projectRoot, "src", `${specifier.slice(2)}.ts`);
      return { url: pathToFileURL(targetPath).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:next-cache") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const revalidatePath = () => {};",
      };
    }
    if (url === "mock:supabase-campamento") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const createCampamentoClient = () => globalThis.__MOCK_CREATE_CAMPAMENTO_CLIENT__();",
      };
    }
    if (url === "mock:coordinacion-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const getCampaSession = () => globalThis.__MOCK_GET_CAMPA_SESSION__();",
      };
    }
    if (url === "mock:admin-general-auth") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const verificarAdminGeneralSession = () => globalThis.__MOCK_VERIFICAR_ADMIN_GENERAL__();",
      };
    }
    return nextLoad(url, context);
  },
});

const filtrosModule = await import("../src/lib/campamento/filtros-inscriptos.ts");
const coordinacionPagosModule = await import("../src/app/campamento/actions/coordinacion-pagos.ts");
const adminGeneralModule = await import("../src/app/campamento/actions/admin-general-actions.ts");

const {
  FILTRO_ETAPA_TODAS,
  FILTRO_ROL_TODOS,
  obtenerRolesDisponibles,
  contarInscriptosPorRol,
  filtrarInscriptosPorEtapaYRol,
} = filtrosModule;
const { getInscriptosEtapa } = coordinacionPagosModule;
const { exportarCampamentoExcelAction } = adminGeneralModule;

let passed = 0;
async function runTest(name, fn) {
  mockCampaSession = null;
  mockAdminGeneralAuth = false;
  await fn();
  passed += 1;
  console.log(`✅ [PASS] ${name}`);
}

// 1. Vista general muestra todos inicialmente
await runTest("1. Vista general sin filtros devuelve todos los registros iniciales", async () => {
  const res = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: FILTRO_ETAPA_TODAS,
    rol: FILTRO_ROL_TODOS,
  });
  assert.equal(res.length, 4);
});

// 2. Filtro por etapa
await runTest("2. Filtro por etapa devuelve únicamente los registros de esa etapa", async () => {
  const res = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: "1ra",
    rol: FILTRO_ROL_TODOS,
  });
  assert.equal(res.length, 2);
  assert.ok(res.every((i) => i.etapa === "1ra Etapa"));
});

// 3. Filtro por rol
await runTest("3. Filtro por rol devuelve únicamente los registros con ese rol", async () => {
  const res = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: FILTRO_ETAPA_TODAS,
    rol: "ANIMADOR",
  });
  assert.equal(res.length, 2);
  assert.ok(res.every((i) => i.rol === "ANIMADOR"));
});

// 4. Combinación etapa + rol (AND)
await runTest("4. Combinación etapa + rol aplica intersección estricta (AND)", async () => {
  const res = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: "1ra",
    rol: "ANIMADOR",
  });
  assert.equal(res.length, 1);
  assert.equal(res[0].nombre, "Lucía");
  assert.equal(res[0].etapa, "1ra Etapa");
  assert.equal(res[0].rol, "ANIMADOR");
});

// 5. Limpiar filtros restaura todos los resultados
await runTest("5. Restablecer filtros a TODAS/TODOS recupera el listado completo", async () => {
  const filtrado = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: "4ta",
    rol: "ANIMADOR",
  });
  assert.equal(filtrado.length, 1);

  const restaurado = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: FILTRO_ETAPA_TODAS,
    rol: FILTRO_ROL_TODOS,
  });
  assert.equal(restaurado.length, sampleInscriptos.length);
});

// 6. Vista individual de etapa filtra por rol correctamente
await runTest("6. Vista individual de etapa filtra por rol sobre los datos de esa etapa", async () => {
  const soloEtapa1 = sampleInscriptos.filter((i) => i.etapa === "1ra Etapa");
  const animadoresEtapa1 = filtrarInscriptosPorEtapaYRol(soloEtapa1, { rol: "ANIMADOR" });
  assert.equal(animadoresEtapa1.length, 1);
  assert.equal(animadoresEtapa1[0].dni, "40000001");
});

// 7. Las opciones de roles corresponden exclusivamente a los datos reales
await runTest("7. Opciones de roles se construyen solo desde datos reales (sin inventar roles)", async () => {
  const soloEtapa1 = sampleInscriptos.filter((i) => i.etapa === "1ra Etapa");
  const rolesEtapa1 = obtenerRolesDisponibles(soloEtapa1);
  assert.deepEqual(rolesEtapa1, ["CRVQUISTA", "ANIMADOR"]);
  assert.ok(!rolesEtapa1.includes("COORDINADOR"), "No debe listar COORDINADOR si no existe en Etapa 1");

  const conteosEtapa1 = contarInscriptosPorRol(soloEtapa1);
  assert.deepEqual(conteosEtapa1, { ANIMADOR: 1, CRVQUISTA: 1 });
});

// 8. Etapa sin registros para un rol produce estado vacío
await runTest("8. Combinación sin coincidencias (Etapa 1 + COORDINADOR) devuelve arreglo vacío", async () => {
  const res = filtrarInscriptosPorEtapaYRol(sampleInscriptos, {
    etapa: "1ra",
    rol: "COORDINADOR",
  });
  assert.equal(res.length, 0);
});

// 9. Los filtros no habilitan acceso a datos de otras etapas (autorización intacta en servidor)
await runTest("9. Coordinador de Etapa 1 no puede acceder a datos de Etapa 2", async () => {
  mockCampaSession = {
    etapa: "1ra Etapa",
    etapaNum: "1",
    coordinador: "Coord 1",
    esDefaultPin: false,
  };

  const resOtraEtapa = await getInscriptosEtapa("2");
  assert.equal(resOtraEtapa.ok, false);
  assert.equal(resOtraEtapa.inscriptos.length, 0);

  const resPropiaEtapa = await getInscriptosEtapa("1");
  assert.equal(resPropiaEtapa.ok, true);
  assert.equal(resPropiaEtapa.inscriptos.length, 2);
  assert.ok(resPropiaEtapa.inscriptos.every((i) => i.etapa === "1ra Etapa"));
});

// 10. Autorización de Admin General y exportación con filtro de rol intactas
await runTest("10. Admin General mantiene validación de sesión y soporta filtro combinado etapa + rol", async () => {
  mockAdminGeneralAuth = false;
  const resNoAuth = await exportarCampamentoExcelAction({ etapa: "1ra", rol: "ANIMADOR" });
  assert.equal(resNoAuth.ok, false);

  mockAdminGeneralAuth = true;
  const resAuth = await exportarCampamentoExcelAction({ etapa: "1ra", rol: "ANIMADOR" });
  assert.equal(resAuth.ok, true);
  assert.equal(resAuth.total, 1);

  const resEmpty = await exportarCampamentoExcelAction({ etapa: "1ra", rol: "COORDINADOR" });
  assert.equal(resEmpty.ok, true);
  assert.equal(resEmpty.total, 0);
});

console.log(`\n==========================================================================`);
console.log(`RESULTADO: ${passed} / ${passed} pruebas aprobadas.`);
console.log(`==========================================================================`);
