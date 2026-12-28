import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { callEcomDrive } from "@/hooks/useEcomDrive";
import { ExternalLink, Send } from "lucide-react";

interface Props {
  partner: { id: string; config: Record<string, any> };
  onSaved: () => void;
}

type Method = { method_id: string; name: string; courier: string };

// ecomdrive_settings is not in the generated types.
const table = (name: string) => (supabase.from as any)(name);

const check = (res: { error: { message: string } | null }) => {
  if (res.error) throw new Error(res.error.message);
};

/** Business ID and API key live in the admin-only ecomdrive_settings table; delivery_partners only records that it is connected. */
const EcomDriveSettings = ({ partner, onSaved }: Props) => {
  const { toast } = useToast();
  const [businessId, setBusinessId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [methodId, setMethodId] = useState("");
  const [methods, setMethods] = useState<Method[]>([]);
  const [autoPush, setAutoPush] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const connected = partner.config?.connected === true;

  const load = async () => {
    const [settings, list] = await Promise.all([
      table("ecomdrive_settings").select("business_id, default_courier_method_id, auto_push").eq("id", "default").maybeSingle(),
      table("ecomdrive_courier_methods").select("method_id, name, courier").eq("enabled", true).order("sort_order"),
    ]);
    if (settings.error || list.error) {
      setResult({ ok: false, message: (settings.error || list.error).message });
      return;
    }
    setBusinessId(settings.data?.business_id ?? "");
    setMethodId(settings.data?.default_courier_method_id ?? "");
    setAutoPush(!!settings.data?.auto_push);
    setMethods(list.data ?? []);
  };

  useEffect(() => { load(); }, []);

  const saveSettings = async (patch: Record<string, unknown>) => {
    const res = await table("ecomdrive_settings").update(patch).eq("id", "default").select("id");
    check(res);
    // RLS hides the row from staff, so an update that matched nothing is a permission problem.
    if (!res.data?.length) throw new Error("Only an admin can change EcomDrive settings.");
  };

  const setPartner = async (enabled: boolean, connectionError: string | null) => {
    if (enabled) {
      check(await supabase.from("delivery_partners").update({ enabled: false } as any).neq("id", partner.id).eq("enabled", true));
    }
    check(await supabase.from("delivery_partners").update({
      enabled,
      config: { ...partner.config, connected: enabled, connection_error: connectionError },
    } as any).eq("id", partner.id));
  };

  const connect = async () => {
    const id = businessId.trim();
    const key = apiKey.trim();
    if (!id || (!key && !connected)) {
      setResult({ ok: false, message: "Enter both the Business ID and the API key." });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      await saveSettings({ business_id: id, ...(key ? { api_key: key } : {}) });
      try {
        await callEcomDrive("test_connection");
        await callEcomDrive("sync_delivery_methods");
      } catch (e: any) {
        await setPartner(false, e?.message || "Connection failed");
        throw e;
      }
      await setPartner(true, null);
      setApiKey("");
      await load();
      setResult({ ok: true, message: "Connected." });
      toast({ title: "EcomDrive connected" });
    } catch (e: any) {
      setResult({ ok: false, message: e?.message || "Connection failed" });
    } finally {
      setBusy(false);
      onSaved();
    }
  };

  const chooseMethod = async (value: string) => {
    const previous = methodId;
    setMethodId(value);
    try {
      await saveSettings({ default_courier_method_id: value || null });
      toast({ title: "Default delivery method saved" });
    } catch (e: any) {
      setMethodId(previous);
      toast({ title: "Save failed", description: e?.message, variant: "destructive" });
    }
  };

  const toggleAutoPush = async (value: boolean) => {
    setAutoPush(value);
    try {
      await saveSettings({ auto_push: value });
    } catch (e: any) {
      setAutoPush(!value);
      toast({ title: "Save failed", description: e?.message, variant: "destructive" });
    }
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="space-y-1 text-[11px] font-medium text-muted-foreground">
          Business ID
          <Input value={businessId} onChange={(e) => setBusinessId(e.target.value)} placeholder="EcomDrive Business ID" autoComplete="off" />
        </label>
        <label className="space-y-1 text-[11px] font-medium text-muted-foreground">
          API key
          <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={connected ? "Saved. Type a new key to replace it" : "EcomDrive API key"} autoComplete="new-password" />
        </label>
      </div>

      {methods.length > 0 && (
        <label className="block space-y-1 text-[11px] font-medium text-muted-foreground">
          Default delivery method
          <select value={methodId} onChange={(e) => chooseMethod(e.target.value)} className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground">
            <option value="">Choose in EcomDrive</option>
            {methods.map((m) => (
              <option key={m.method_id} value={m.method_id}>
                {m.name} ({m.courier})
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2">
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          <span className="block font-medium text-foreground">Send new orders automatically</span>
          Within 5 minutes they appear in EcomDrive&apos;s Web Order List for you to approve. Online payments are sent once marked as paid.
        </p>
        <Switch checked={autoPush} onCheckedChange={toggleAutoPush} aria-label="Send new orders to EcomDrive automatically" />
      </div>

      {result && (
        <div role="status" className={`text-[11px] rounded-lg px-3 py-2 ${result.ok ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" : "bg-destructive/10 text-destructive"}`}>
          {result.message}
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
        <Button size="sm" className="gap-1.5 h-10 sm:h-9" onClick={connect} disabled={busy}>
          <Send size={13} /> {busy ? "Checking..." : "Connect / Save"}
        </Button>
        <a href="https://grow.ecomdrivebd.com/setting/integrations?tab=external-api" target="_blank" rel="noopener noreferrer" className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 sm:ml-auto">
          <ExternalLink size={12} /> Get the API key in EcomDrive
        </a>
      </div>
    </div>
  );
};

export default EcomDriveSettings;
