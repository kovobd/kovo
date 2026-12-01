import { useState, useCallback } from "react";
import Cropper, { Area } from "react-easy-crop";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";

export type CropAspect = "4:5" | "16:9" | "1:1";

interface Props {
  open: boolean;
  imageSrc: string | null;
  aspect: CropAspect;
  onCancel: () => void;
  onCrop: (blob: Blob) => void | Promise<void>;
  /** Largest longest-edge in px (e.g. small avatars). Default: full resolution up to 4000 px. */
  outputMaxEdge?: number;
}

const ASPECT_RATIO: Record<CropAspect, number> = {
  "4:5": 4 / 5,
  "16:9": 16 / 9,
  "1:1": 1,
};

const DEFAULT_OUT: Record<CropAspect, { w: number; h: number }> = {
  "4:5": { w: 2000, h: 2500 },
  "16:9": { w: 1920, h: 1080 },
  "1:1": { w: 1600, h: 1600 },
};

const HINT: Record<CropAspect, string> = {
  "4:5": "4:5 (portrait) · full quality",
  "16:9": "16:9 (landscape) · full quality",
  "1:1": "1:1 (square) · full quality",
};

const canvasToBlob = (canvas: HTMLCanvasElement, quality: number): Promise<Blob> =>
  new Promise((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error("blob failed"))), "image/jpeg", quality),
  );

/** Longest edge of a cropped photo. Larger crops are scaled down to this. */
const MAX_EDGE = 4000;

// The cropped area at its own resolution (never enlarged, so no blur), as a
// near-lossless JPEG. If the photo already has the right shape and was not
// zoomed or moved, the uploaded file itself is returned, untouched.
const getCroppedBlob = async (src: string, area: Area, maxEdge = MAX_EDGE): Promise<Blob> => {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
  const whole =
    Math.round(area.x) <= 1 && Math.round(area.y) <= 1 &&
    Math.abs(area.width - img.naturalWidth) <= 2 && Math.abs(area.height - img.naturalHeight) <= 2;
  if (whole && Math.max(img.naturalWidth, img.naturalHeight) <= maxEdge) {
    try {
      const original = await (await fetch(src)).blob();
      if (original.type.startsWith("image/") && original.type !== "image/svg+xml") return original;
    } catch {
      /* re-encode below */
    }
  }
  const scale = Math.min(1, maxEdge / Math.max(area.width, area.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(area.width * scale));
  canvas.height = Math.max(1, Math.round(area.height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#ffffff"; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, area.x, area.y, area.width, area.height, 0, 0, canvas.width, canvas.height);
  return canvasToBlob(canvas, 0.97);
};

const ImageCropper = ({ open, imageSrc, aspect, onCancel, onCrop, outputMaxEdge }: Props) => {
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [area, setArea] = useState<Area | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("Cropping…");

  const onComplete = useCallback((_: Area, px: Area) => setArea(px), []);

  const handleSave = async () => {
    if (!imageSrc || !area) return;
    setBusy(true);
    setBusyLabel("Cropping…");
    try {
      const blob = await getCroppedBlob(imageSrc, area, outputMaxEdge);
      setBusyLabel("Uploading…");
      await onCrop(blob);
    } finally {
      setBusy(false);
      setBusyLabel("Cropping…");
    }
  };

  const reset = () => { setCrop({ x: 0, y: 0 }); setZoom(1); };

  // Frame height for the cropper canvas — keep it visually balanced per aspect
  const frameClass =
    aspect === "4:5" ? "aspect-[4/5] max-h-[60vh] mx-auto"
    : aspect === "16:9" ? "aspect-[16/9]"
    : "aspect-square max-h-[60vh] mx-auto";

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onCancel(); }}>
      <DialogContent
        overlayClassName="admin-shell !bg-foreground/20 backdrop-blur-[2px]"
        className="admin-shell max-w-[min(720px,calc(100vw-2rem))] gap-5 rounded-[14px] border-0 bg-card p-6 text-card-foreground shadow-[var(--a-shadow-pop)] sm:rounded-[14px]"
      >
        <DialogHeader className="space-y-1 pr-8">
          <DialogTitle className="a-h2 text-card-foreground">Crop image · {aspect}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className={`relative w-full overflow-hidden rounded-[12px] bg-muted shadow-[inset_0_0_0_1px_hsl(var(--border))] ${frameClass}`}>
            {imageSrc && (
              <Cropper
                image={imageSrc}
                crop={crop}
                zoom={zoom}
                aspect={ASPECT_RATIO[aspect]}
                showGrid
                onCropChange={setCrop}
                onZoomChange={setZoom}
                onCropComplete={onComplete}
                restrictPosition
              />
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="a-label">Zoom</span>
              <button type="button" onClick={reset} className="a-btn a-btn-ghost a-btn-sm h-7 px-2">Reset</button>
            </div>
            <Slider value={[zoom]} min={1} max={3} step={0.01} onValueChange={(v) => setZoom(v[0])} />
          </div>
          <p className="a-caption">{HINT[aspect]} · Drag to position.</p>
          {busy && (
            <div className="flex items-center gap-2 rounded-[10px] bg-muted px-3 py-2 text-xs text-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))]" role="status" aria-live="polite">
              <span className="inline-block h-3 w-3 rounded-full border-2 border-foreground/30 border-t-foreground animate-spin" />
              <span>{busyLabel}</span>
            </div>
          )}
        </div>
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" className="a-btn a-btn-ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button type="button" className="a-btn a-btn-primary" onClick={handleSave} disabled={busy || !area}>{busy ? busyLabel : "Crop & Use"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default ImageCropper;