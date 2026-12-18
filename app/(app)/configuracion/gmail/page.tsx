import { requireUser } from "@/lib/auth/current-user";
import { getPaymentMethods } from "@/lib/queries/expenses";
import { getGmailState } from "@/lib/queries/gmail";
import { dateInTimezone, formatDateShort, formatMonthYear, parseISO, timeInTimezone } from "@/lib/utils/dates";
import { PageHeader } from "@/components/layout/page-header";
import { GmailIntegration } from "@/components/settings/gmail-integration";

export const metadata = { title: "Uber desde Gmail" };
// Sincronizar lee varios mails: la Server Action necesita más que el tiempo por defecto.
export const maxDuration = 60;

const ERRORS: Record<string, string> = {
  "sin-credenciales": "Todavía no están cargadas las credenciales de Google (GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET).",
  "permiso-denegado": "No diste permiso para leer Gmail, así que no se conectó nada.",
  "estado-invalido": "El enlace de autorización venció o no coincide con tu sesión. Probá conectar de nuevo.",
  "permiso-insuficiente": "Faltó aceptar el permiso de lectura de Gmail. Probá de nuevo y dejá la casilla marcada.",
  "sin-refresh-token": "Google no devolvió un permiso duradero. Quitá el acceso de la app en tu cuenta de Google y reconectá.",
  "no-se-pudo-conectar": "No pudimos completar la conexión con Google. Intentá de nuevo en un rato.",
};

export default async function GmailSettingsPage({ searchParams }: PageProps<"/configuracion/gmail">) {
  const user = await requireUser();
  const params = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

  const [state, paymentMethods] = await Promise.all([
    getGmailState(user.id, user.timezone),
    getPaymentMethods(user.id, { activeOnly: true }),
  ]);

  const rawError = first(params.error);
  const initialError = rawError ? (ERRORS[rawError] ?? "No se pudo conectar con Gmail.") : null;

  // Formateamos en el servidor con la zona del usuario para evitar desajustes de hidratación.
  const lastSync = state.connection?.lastSyncAt ? new Date(state.connection.lastSyncAt) : null;
  const lastSyncLabel = lastSync
    ? `${formatDateShort(dateInTimezone(lastSync, user.timezone))} a las ${timeInTimezone(lastSync, user.timezone)}`
    : null;
  const { year, month } = parseISO(state.currentMonth.label);

  return (
    <div className="mx-auto max-w-xl animate-in">
      <PageHeader
        title="Uber desde Gmail"
        subtitle="Importa tus viajes automáticamente desde los recibos"
        backHref="/configuracion"
      />
      <GmailIntegration
        state={state}
        paymentMethods={paymentMethods}
        lastSyncLabel={lastSyncLabel}
        monthLabel={formatMonthYear(year, month)}
        initialError={initialError}
        justConnected={first(params.conectado) === "1"}
      />
    </div>
  );
}
