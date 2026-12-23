// Charge une image choisie par l'utilisateur. Toujours par une adresse `data:`, jamais `blob:` (URL.createObjectURL) :
// la politique de sécurité de l'application installée (tauri.conf.json, img-src) refuse `blob:`, et toute photo
// échouait alors, alors que le serveur de développement, sans cette politique, l'acceptait.
export function loadImageFile(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("image"));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("image"));
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}
