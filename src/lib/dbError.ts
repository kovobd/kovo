import { toast } from "@/hooks/use-toast";

/**
 * Supabase returns errors instead of throwing them. Shows the error and
 * returns true, so callers can stop: `if (failed(error, "Delete failed")) return;`
 */
export function failed(error: { message?: string } | null | undefined, title = "Could not save"): boolean {
  if (!error) return false;
  toast({ title, description: error.message || "Please try again", variant: "destructive" });
  return true;
}
