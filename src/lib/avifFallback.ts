// Uploaded (r2:) photos are served as AVIF. Large ones use <picture> with a
// JPEG fallback (CdnImage, HeroSlider), but small plain <img>s (thumbnails,
// cart, search results) point straight at the AVIF copy. A phone that cannot
// show AVIF (iPhones before iOS 16.4, very old Android) fires an error on
// those; this switches the image to the JPEG copy stored next to it, once.

const AVIF = /\.avif(?=$|[?#\s,])/g;

function toJpeg(img: HTMLImageElement): void {
  img.dataset.avifFallback = "1";
  if (img.srcset) img.srcset = img.srcset.replace(AVIF, ".jpg");
  img.src = img.src.replace(AVIF, ".jpg");
}

export function installAvifFallback(): void {
  if (typeof window === "undefined") return;
  // Server-rendered images may have failed before this script ran.
  document.querySelectorAll("img").forEach((img) => {
    if (img.complete && img.naturalWidth === 0 && !img.closest("picture") && /\.avif(?=$|[?#])/.test(img.currentSrc || img.src)) {
      toJpeg(img);
    }
  });
  window.addEventListener(
    "error",
    (event) => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement)) return;
      if (img.dataset.avifFallback || img.closest("picture")) return;
      const current = img.currentSrc || img.src;
      if (!/\.avif(?=$|[?#])/.test(current)) return;
      toJpeg(img);
    },
    true, // image errors do not bubble: listen in the capture phase
  );
}
