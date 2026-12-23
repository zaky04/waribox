import { MAX_PRODUCT_IMAGE_CHARS } from "@gestion-boutique/core";
import { loadImageFile } from "./loadImage";

// Réduit une photo (souvent plusieurs Mo, sortie d'un téléphone) en vignette carrée JPEG : recadrée au centre,
// 128 px, qualité abaissée jusqu'à tenir sous la limite acceptée par le service (MAX_PRODUCT_IMAGE_CHARS).
const SIZE = 128;
const QUALITIES = [0.75, 0.6, 0.45, 0.3];

/** `size` : côté en pixels (128 pour une tuile produit ; davantage pour une photo qui sert de preuve). */
export async function fileToThumbnail(file: File, size = SIZE): Promise<string> {
  const img = await loadImageFile(file);
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  if (!side) throw new Error("image");
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("image");
  // Fond blanc : un PNG transparent deviendrait noir en JPEG.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
  for (const quality of QUALITIES) {
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (dataUrl.length <= MAX_PRODUCT_IMAGE_CHARS) return dataUrl;
  }
  throw new Error("image");
}
