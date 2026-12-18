"use client";

import { useActionState, useEffect, useRef, useState, useTransition } from "react";
import { AlertTriangle, CheckCircle2, Link2, Mail, RefreshCw, Unplug } from "lucide-react";
import { disconnectGmail, setGmailAutoSync, syncGmailNow, updateGmailSettings } from "@/lib/actions/gmail";
import type { ActionResult } from "@/lib/actions/types";
import type { GmailState } from "@/lib/queries/gmail";
import type { PaymentMethodDTO } from "@/lib/queries/expenses";
import { formatMoney } from "@/lib/utils/money";
import { cn } from "@/lib/utils/cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, FormError } from "@/components/ui/field";
import { Input, Select } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";

interface GmailIntegrationProps {
  state: GmailState;
  paymentMethods: PaymentMethodDTO[];
  /** Fecha/hora de la última sincronización ya formateada en el servidor. */
  lastSyncLabel: string | null;
  monthLabel: string;
  /** Mensaje de error que llega como query param desde el callback de Google. */
  initialError: string | null;
  justConnected: boolean;
}

export function GmailIntegration({
  state,
  paymentMethods,
  lastSyncLabel,
  monthLabel,
  initialError,
  justConnected,
}: GmailIntegrationProps) {
  const { success, error: toastError } = useToast();
  const [pending, startTransition] = useTransition();
  const [disconnecting, setDisconnecting] = useState(false);
  const announced = useRef(false);

  useEffect(() => {
    if (announced.current) return;
    announced.current = true;
    if (justConnected) success("Gmail conectado. Tocá “Sincronizar ahora” para traer tus viajes.");
    else if (initialError) toastError(initialError);
  }, [justConnected, initialError, success, toastError]);

  const runSync = () => {
    startTransition(async () => {
      const res = await syncGmailNow();
      if (res.ok) success(res.message ?? "Listo.");
      else toastError(res.error);
    });
  };

  const toggleAuto = (enabled: boolean) => {
    startTransition(async () => {
      const res = await setGmailAutoSync(enabled);
      if (res.ok) success(res.message ?? "Actualizado.");
      else toastError(res.error);
    });
  };

  const confirmDisconnect = () => {
    startTransition(async () => {
      const res = await disconnectGmail();
      if (res.ok) success(res.message ?? "Desconectado.");
      else toastError(res.error);
      setDisconnecting(false);
    });
  };

  if (!state.configured) {
    return <SetupInstructions />;
  }

  if (!state.connection) {
    return (
      <div className="flex flex-col gap-4">
        <FormError message={initialError} />
        <Card>
          <CardBody className="flex flex-col items-center gap-4 py-8 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-3xl bg-primary-soft text-primary">
              <Mail className="h-7 w-7" />
            </span>
            <div>
              <p className="text-base font-semibold">Conectá tu Gmail</p>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted">
                Leemos solo los mails de Uber y creamos un gasto por cada viaje. Así ves cuánto gastás por mes sin cargar nada a
                mano.
              </p>
            </div>
            <a
              href="/api/integrations/gmail/connect"
              className="inline-flex h-12 items-center gap-2 rounded-2xl bg-primary px-5 text-[15px] font-semibold text-primary-foreground transition hover:bg-primary-hover"
            >
              <Link2 className="h-4 w-4" /> Conectar Gmail
            </a>
            <p className="text-xs text-muted">Permiso de solo lectura. Podés desconectarlo cuando quieras.</p>
          </CardBody>
        </Card>
      </div>
    );
  }

  const c = state.connection;
  const needsReauth = c.lastSyncStatus === "reauth";
  const failed = c.lastSyncStatus === "error";

  return (
    <div className={cn("flex flex-col gap-4", pending && "opacity-80")}>
      <FormError message={initialError} />

      <Card>
        <CardHeader
          title="Cuenta conectada"
          subtitle={c.email}
          action={
            needsReauth ? (
              <Badge tone="danger">Reconectar</Badge>
            ) : failed ? (
              <Badge tone="warning">Con errores</Badge>
            ) : (
              <Badge tone="success">Activa</Badge>
            )
          }
        />
        <CardBody className="flex flex-col gap-4 pt-3">
          {needsReauth || failed ? (
            <div
              className={cn(
                "flex items-start gap-2 rounded-2xl px-4 py-3 text-sm",
                needsReauth ? "bg-danger-soft text-danger" : "bg-warning-soft text-warning",
              )}
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{c.lastSyncError ?? "La última sincronización falló."}</span>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2">
            <Tile
              label="Uber este mes"
              value={formatMoney(state.currentMonth.total)}
              sub={`${monthLabel} · ${state.currentMonth.count} viaje${state.currentMonth.count === 1 ? "" : "s"}`}
            />
            <Tile
              label="Importado de Gmail"
              value={formatMoney(state.currentMonth.importedTotal)}
              sub={`${state.currentMonth.importedCount} este mes · ${c.totalImportedCount} en total`}
            />
          </div>

          <p className="text-xs text-muted">
            {lastSyncLabel ? `Última sincronización: ${lastSyncLabel}.` : "Todavía no sincronizaste."}
            {c.autoSync ? " Se repite automáticamente una vez por día." : " La sincronización automática está desactivada."}
          </p>

          <div className="flex flex-col gap-2 sm:flex-row">
            {needsReauth ? (
              <a
                href="/api/integrations/gmail/connect"
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-primary px-4 text-[15px] font-semibold text-primary-foreground"
              >
                <Link2 className="h-4 w-4" /> Volver a conectar
              </a>
            ) : (
              <Button onClick={runSync} loading={pending} size="lg" className="flex-1">
                <RefreshCw className="h-4 w-4" /> Sincronizar ahora
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Preferencias" subtitle="Cómo se importan los viajes" />
        <CardBody className="flex flex-col gap-4 pt-3">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={c.autoSync}
              onChange={(e) => toggleAuto(e.target.checked)}
              className="mt-0.5 h-5 w-5 rounded accent-[var(--primary)]"
            />
            <span className="text-sm">
              <span className="block font-medium">Sincronizar automáticamente</span>
              <span className="block text-muted">Una vez por día buscamos recibos nuevos y los agregamos solos.</span>
            </span>
          </label>
          <SettingsForm connection={c} paymentMethods={paymentMethods} />
        </CardBody>
      </Card>

      <Card>
        <CardBody className="flex flex-col gap-3">
          <p className="text-sm text-muted">
            Al desconectar se borran los permisos y los tokens guardados. Los gastos que ya se importaron siguen en tu historial.
          </p>
          <Button variant="outline" className="self-start text-danger" onClick={() => setDisconnecting(true)}>
            <Unplug className="h-4 w-4" /> Desconectar Gmail
          </Button>
        </CardBody>
      </Card>

      <ConfirmDialog
        open={disconnecting}
        onClose={() => setDisconnecting(false)}
        onConfirm={confirmDisconnect}
        title="¿Desconectar Gmail?"
        description="Dejaremos de importar tus viajes de Uber. Los gastos ya importados se conservan."
        confirmLabel="Desconectar"
        danger
        loading={pending}
      />
    </div>
  );
}

function SettingsForm({
  connection,
  paymentMethods,
}: {
  connection: NonNullable<GmailState["connection"]>;
  paymentMethods: PaymentMethodDTO[];
}) {
  const [state, action, pending] = useActionState<ActionResult<undefined> | null, FormData>(updateGmailSettings, null);
  const { success } = useToast();
  const errors = state && !state.ok ? (state.fieldErrors ?? {}) : {};
  const handled = useRef(false);

  useEffect(() => {
    if (state?.ok && !handled.current) {
      handled.current = true;
      success(state.message ?? "Preferencias guardadas.");
    }
  }, [state, success]);

  return (
    <form action={action} className="flex flex-col gap-4" noValidate>
      <FormError message={state && !state.ok && !Object.keys(errors).length ? state.error : null} />
      <Field
        label="Importar viajes desde"
        htmlFor="g-since"
        error={errors.syncSince}
        hint="No se traen recibos anteriores a esta fecha."
      >
        <Input id="g-since" name="syncSince" type="date" defaultValue={connection.syncSince} required />
      </Field>
      <Field
        label="Método de pago por defecto"
        htmlFor="g-pm"
        error={errors.defaultPaymentMethodId}
        hint="Se usa cuando el recibo no dice con qué pagaste."
      >
        <Select id="g-pm" name="defaultPaymentMethodId" defaultValue={connection.defaultPaymentMethodId ?? ""}>
          <option value="">Elegir automáticamente</option>
          {paymentMethods.map((m) => (
            <option key={m.id} value={m.id}>
              {m.icon} {m.name}
            </option>
          ))}
        </Select>
      </Field>
      <Button type="submit" loading={pending} className="self-start">
        Guardar preferencias
      </Button>
    </form>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-2xl bg-surface-2 px-3 py-2.5">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted">{label}</p>
      <p className="truncate text-base font-semibold tabular">{value}</p>
      {sub ? <p className="truncate text-xs text-muted">{sub}</p> : null}
    </div>
  );
}

/** Qué hay que configurar cuando faltan las credenciales de Google. */
function SetupInstructions() {
  return (
    <Card>
      <CardHeader title="Falta configurar Google" subtitle="Una sola vez, desde Google Cloud" />
      <CardBody className="flex flex-col gap-3 pt-3 text-sm">
        <p className="text-muted">
          Para leer los recibos hace falta una credencial propia de Google. Es gratis y se hace una vez:
        </p>
        <ol className="flex list-decimal flex-col gap-2 pl-5 text-muted">
          <li>
            Entrá a <span className="font-medium text-foreground">console.cloud.google.com</span> y creá un proyecto.
          </li>
          <li>
            Activá la <span className="font-medium text-foreground">Gmail API</span> en “APIs y servicios”.
          </li>
          <li>
            En “Pantalla de consentimiento” elegí <span className="font-medium text-foreground">Externo</span>, agregá tu mail como
            usuario y publicá la app (sin verificar está bien para uso personal).
          </li>
          <li>
            Creá credenciales de tipo <span className="font-medium text-foreground">ID de cliente de OAuth → Aplicación web</span>{" "}
            y agregá como URI de redireccionamiento:
            <code className="mt-1 block break-all rounded-lg bg-surface-2 px-2 py-1 text-xs text-foreground">
              https://TU-APP.vercel.app/api/integrations/gmail/callback
            </code>
          </li>
          <li>
            Cargá en Vercel las variables <code className="text-foreground">GOOGLE_CLIENT_ID</code>,{" "}
            <code className="text-foreground">GOOGLE_CLIENT_SECRET</code>, <code className="text-foreground">APP_URL</code> y{" "}
            <code className="text-foreground">CRON_SECRET</code>, y volvé a desplegar.
          </li>
        </ol>
        <p className="flex items-start gap-2 rounded-2xl bg-surface-2 px-4 py-3 text-muted">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
          El detalle paso a paso está en el README del proyecto, en la sección “Importar Uber desde Gmail”.
        </p>
      </CardBody>
    </Card>
  );
}
