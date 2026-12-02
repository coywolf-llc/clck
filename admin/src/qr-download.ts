/**
 * Starts the download of a file that the admin made in the browser (a QR code). The file is
 * a Blob URL and an `<a download>`: nothing is sent anywhere, and the CSP needs no change.
 * The URL is revoked a minute later, when the browser has the file.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
