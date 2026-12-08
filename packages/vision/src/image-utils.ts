import { createHash } from "node:crypto";

export function decodeImageData(imageData: Uint8Array | string): Buffer {
  if (typeof imageData !== "string") {
    return Buffer.from(imageData);
  }
  const commaIndex = imageData.indexOf(",");
  const base64Payload =
    imageData.startsWith("data:") && commaIndex !== -1
      ? imageData.slice(commaIndex + 1)
      : imageData;
  return Buffer.from(base64Payload, "base64");
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
