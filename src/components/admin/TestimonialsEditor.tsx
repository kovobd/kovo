import { useState, useEffect } from "react";
import { failed } from "@/lib/dbError";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { Plus, Pencil, Trash2, Save, X } from "lucide-react";
import ImageUpload from "@/components/admin/ImageUpload";
import { bumpStorefrontVersion } from "@/lib/storefrontCache";

interface Testimonial {
  id: string;
  name: string;
  review: string;
  rating: number;
  image_url: string | null;
  main_image_url: string | null;
  sort_order: number;
}

const TestimonialsEditor = () => {
  const [items, setItems] = useState<Testimonial[]>([]);
  const [editing, setEditing] = useState<Testimonial | null>(null);
  const [isNew, setIsNew] = useState(false);
  const { toast } = useToast();

  const load = async () => {
    const { data } = await supabase.from("testimonials").select("*").order("sort_order");
    setItems((data as any) ?? []);
  };

  useEffect(() => { load(); }, []);

  const startNew = () => {
    setEditing({ id: "", name: "", review: "", rating: 5, image_url: null, main_image_url: null, sort_order: items.length });
    setIsNew(true);
  };

  const handleSave = async () => {
    if (!editing || !editing.name.trim() || !editing.review.trim()) return;
    const payload = {
      name: editing.name,
      review: editing.review,
      rating: editing.rating,
      image_url: editing.image_url,
      main_image_url: editing.main_image_url,
      sort_order: editing.sort_order,
    };
    if (isNew) {
      const { error } = await supabase.from("testimonials").insert(payload as any);
      if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    } else {
      const { error } = await supabase.from("testimonials").update(payload as any).eq("id", editing.id);
      if (error) { toast({ title: "Error", description: error.message, variant: "destructive" }); return; }
    }
    bumpStorefrontVersion();
    toast({ title: isNew ? "Testimonial added" : "Testimonial updated" });
    setEditing(null);
    load();
  };

  const handleDelete = async (id: string) => {
    const { error } = await supabase.from("testimonials").delete().eq("id", id);
    if (failed(error, "Delete failed")) return;
    bumpStorefrontVersion();
    toast({ title: "Testimonial deleted" });
    load();
  };

  return (
    <div className="space-y-3">
      {items.map((t) => (
        <div key={t.id} className="flex items-center justify-between bg-secondary/50 rounded-lg px-3 py-2">
          <div className="flex items-center gap-3 flex-1 min-w-0">
            {t.main_image_url ? (
              <img src={t.main_image_url} alt={t.name} className="h-10 w-10 rounded-md object-cover border border-border/40" />
            ) : t.image_url ? (
              <img src={t.image_url} alt={t.name} className="h-10 w-10 rounded-full object-cover border border-border/40" />
            ) : (
              <div className="h-10 w-10 rounded-md bg-muted" />
            )}
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground">{t.name} — ⭐ {t.rating}</p>
              <p className="text-xs text-muted-foreground truncate">{t.review}</p>
            </div>
          </div>
          <div className="flex gap-1 ml-2">
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => { setEditing({ ...t }); setIsNew(false); }}><Pencil size={13} /></Button>
            <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => handleDelete(t.id)}><Trash2 size={13} /></Button>
          </div>
        </div>
      ))}

      {editing && (
        <div className="border border-border rounded-lg p-3 space-y-3">
          <Input placeholder="Customer name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          <Textarea placeholder="Review text" value={editing.review} onChange={(e) => setEditing({ ...editing, review: e.target.value })} rows={2} />
          <div className="grid grid-cols-2 gap-2">
            <Input type="number" min={1} max={5} placeholder="Rating (1-5)" value={editing.rating} onChange={(e) => setEditing({ ...editing, rating: Math.min(5, Math.max(1, +e.target.value)) })} />
            <Input type="number" placeholder="Sort order" value={editing.sort_order} onChange={(e) => setEditing({ ...editing, sort_order: +e.target.value })} />
          </div>
          <ImageUpload
            value={editing.image_url ? [editing.image_url] : []}
            onChange={(urls) => setEditing({ ...editing, image_url: urls[0] || null })}
            multiple={false}
            label="Profile Avatar (optional)"
            hint="Recommended: 200 × 200 px · Square · JPG or PNG"
          />
          <ImageUpload
            value={editing.main_image_url ? [editing.main_image_url] : []}
            onChange={(urls) => setEditing({ ...editing, main_image_url: urls[0] || null })}
            multiple={false}
            label="Showcase Image"
            hint="Recommended: 800 × 1000 px · Portrait works best · Featured in the masonry grid"
          />
          <div className="flex gap-2">
            <Button size="sm" onClick={handleSave}><Save size={13} className="mr-1" /> Save</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}><X size={13} className="mr-1" /> Cancel</Button>
          </div>
        </div>
      )}

      {!editing && <Button size="sm" variant="outline" onClick={startNew}><Plus size={13} className="mr-1" /> Add Testimonial</Button>}
    </div>
  );
};

export default TestimonialsEditor;
